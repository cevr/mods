// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock's Jobs and Automations rows on a phone (owner, 2026-12-07, by a recording at a phone's width:
// "maybe we could do like a sort of a marquee effect where it kind of just scrolls horizontally so we can see
// everything and also give the ability to scroll horizontally"). The simulated TUI (sim-tui/): the fork's real TUI in this
// process with Prime loaded by path, in front of the server double, on a virtual clock. The wake server's stand-in answers
// seven running jobs and two alarms (one of them short enough to fit a phone's row), or one monitor, both kinds
// in the one Automations tab.
//
// L1: a phone's job and automation row keep their mark and their name put and move the rest of the row a cell a step,
// so every word of it is read in turn; the row that fits never moves. L2: a sideways wheel step over a row, or
// shift+←/→ on the caret's row, moves it four cells by hand and holds it there; once it leaves view the hold is gone.
// L3: one marquee timer for a tab's list of rows, at 250 ms, none while the dock is hidden, none while no row of the
// list moves, and none at a wide terminal. L4: a wide terminal draws the rows exactly as it did before.
import { Effect, Option, Schema } from "effect"
import type { JobShown } from "@dotfiles/opencode-wake/job"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import { litWords } from "./dock-lit.ts"
import * as App from "../../sim-tui/app.ts"
import { type Model, type Rpc, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-narrow-tabs.sim.test.tsx"
/** Seeds this file runs: one walks the jobs' and wakes' rows at a phone's width, one the monitors'. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
/** A phone's width: under rows.ts's COMPACT_WIDTH (60), tall enough that the height alone would not collapse it. */
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 45, height: 44 }

App.bootTest(BOOT)

const model: Model = () => [text("Done.")]
const STEP_MS = 250

/** Seven running jobs, each saying more than a phone's row holds. */
const JOBS: ReadonlyArray<{ id: string; note: string; command: string }> = Array.from({ length: 7 }, (_, at) => ({
  id: `jb0${at + 1}`,
  note: `Job ${at + 1} reads the build's failures and retries the flaky suite`,
  command: `bun run build ${at + 1}`,
}))
/** Two alarms: one too long for a phone's row, one that fits it whole. */
const WAKE_LONG = "Check the CI pipeline for the nightly release candidate"
/** The alarm short enough to fit a phone's row whole. */
const WAKE_SHORT = "ok"
const MONITOR = "gh pr checks 12 --watch"
/** The words each row is found by: a phone cuts a row's name at its end, so a row is found by its first words. */
const JOB_KEY = JOBS[0]!.note.slice(0, 12)
const NEXT_KEY = JOBS[3]!.note.slice(0, 12)
const WAKE_KEY = WAKE_LONG.slice(0, 12)
/** The alarm that fits a phone's row: its lead and its first word. */
const SHORT_KEY = "◇ ok  wake"

/** A pending wake the stand-in answers: an alarm's note, or a monitor's command. */
type Pending = {
  readonly id: string
  readonly kind: "alarm" | "monitor"
  readonly dueAt: number
  readonly note: string
  readonly mode: "wake"
  readonly command?: string
  readonly intervalSeconds?: number
}

const Session = Schema.Struct({ sessionID: Schema.String })
/** The wake server's stand-in: the seed's jobs, and its alarms or its one monitor. */
const wakes = (jobList: typeof JOBS, entries: ReadonlyArray<Pending>): Rpc => (call) => {
  if (call.rpcID !== WAKES.id) return Option.none()
  if (call.method === "pending") return Option.some({ now: App.EPOCH, entries: entries.map((entry) => ({ setAt: App.EPOCH, ...entry })), notices: [] })
  if (call.method !== "jobs") return Option.none()
  return Schema.decodeUnknownOption(Session)(call.input).pipe(
    Option.map(({ sessionID }) => ({
      now: App.EPOCH,
      jobs: jobList.map(
        (each) =>
          ({
            ...each,
            sessionID,
            cwd: "/nonexistent/loop-probe-x",
            setAt: App.EPOCH,
            startedAt: App.EPOCH,
            logTail: "",
            state: "running",
          }) satisfies JobShown,
      ),
    })),
  )
}

/** This seed's name in the sim's trace. */
const seedKey = (monitorsOnly: boolean): string => {
  if (monitorsOnly) return "prime-dock-narrow-monitors"
  return "prime-dock-narrow-tabs"
}
/** The stand-in a seed answers with: no jobs and one monitor, or seven jobs and two alarms. */
const stand = (monitorsOnly: boolean): Rpc => {
  if (monitorsOnly) return wakes([], MONITORS)
  return wakes(JOBS, ALARMS)
}
/** The tab a seed walks, and the words it finds that tab's row by. */
const walk = (monitorsOnly: boolean) => {
  if (monitorsOnly) return { tab: "automations", key: MONITOR.slice(0, 12) }
  return { tab: "jobs", key: JOB_KEY }
}
/** The counts the dock's line shows for a seed. */
const countWords = (monitorsOnly: boolean): ReadonlyArray<string> => {
  if (monitorsOnly) return ["1 automation"]
  return ["7 jobs", "2 automations"]
}

const ALARMS: ReadonlyArray<Pending> = [
  { id: "wk01", kind: "alarm", dueAt: App.EPOCH + 3_600_000, note: WAKE_LONG, mode: "wake" },
  { id: "wk02", kind: "alarm", dueAt: App.EPOCH + 3_600_000, note: WAKE_SHORT, mode: "wake" },
]
const MONITORS: ReadonlyArray<Pending> = [{ id: "mn01", kind: "monitor", dueAt: App.EPOCH + 7_200_000, note: "watch", mode: "wake", command: MONITOR, intervalSeconds: 60 }]

type Shot = { readonly text: ReadonlyArray<string>; readonly timers: number }

/** The marquee's timers set so far: a list of rows' `every 250`. */
const marquees = (tui: App.Tui) => tui.trace().filter((entry) => entry.kind === "timer" && entry.value === "every 250").length
/** The dock's caret on its tab line: the underline under the Subagents tab's count. */
const caretOnTabs = (frame: App.Frame) => litWords(frame).some((words) => /^\d+ subagents?$/.test(words))
/** The dock's tab line: the row that counts the subagents. */
const tabLine = (frame: ReadonlyArray<string>) => frame.find((line) => line.includes("subagents")) ?? ""
/** Everything from the tab line down: the dock's rows and its hint line. */
const dock = (frame: ReadonlyArray<string>) => frame.slice(Math.max(0, frame.indexOf(tabLine(frame))))
/** The dock's row whose words start `key` (a phone's row cuts its name, so a row is found by its first words). */
const lineOf = (frame: ReadonlyArray<string>, key: string) => dock(frame).find((line) => line.includes(key)) ?? ""
const rowOf = (frame: ReadonlyArray<string>, key: string) => {
  const line = lineOf(frame, key)
  if (line === "") return -1
  return frame.indexOf(line)
}
/** A line with its digits masked: the times turn every second, the marquee and the hand do not. */
const masked = (line: string) => line.replace(/\d/g, "#")

/** A moving row's lead — its mark and its cut name, up to the blanks after it — and the window of its rest. */
const leadOf = (line: string) => {
  const cut = line.indexOf("…")
  if (cut < 0) return line
  const at = line.indexOf("  ", cut)
  if (at < 0) return line
  return line.slice(0, at)
}
const restOf = (line: string) => line.slice(leadOf(line).length + 2)
/** The lead from the row's name on: the mark before it turns with the state (the spinner), the name does not. */
const named = (line: string, name: string) => {
  const lead = leadOf(line)
  return lead.slice(Math.max(0, lead.indexOf(name)))
}
/** A row's lead without its mark: the name's cells, the same every step. */
const still = (line: string) => leadOf(line).replace(/^\s*\S/, "")
/** A wide frame's row where the dock ends: what lies right of it on the line is the session's own. */
const ahead = (line: string) => line.split(/ {2,}\/tmp\/opencode/)[0] ?? line
/** A wide row with its mark's frame (the spinner) and its digits stood for: the cells that never turn. */
const framed = (line: string) => masked(line).replace(/^(\s*)\S/, "$1·")

/** The wide rows the base drew, cell for cell: its spinner's frame and its digits are the only cells that turn. */
const WIDE = {
  jobs: " · job  Job # reads the build's failure…  bun run build #            running  ##s  started ##:##",
  wakes: " · ok                                wake · once                                 pending  in ##m",
  monitor: " · gh pr checks ## --watch  not checked yet                                        watching  ##s",
} as const

const play = (seed: number, monitorsOnly: boolean) =>
  App.seed(
    BOOT,
    {
      key: seedKey(monitorsOnly),
      seed,
      model,
      rpc: stand(monitorsOnly),
    },
    (tui) =>
      Effect.gen(function* () {
        const shots = new Map<string, Shot>()
        // This seed's timers: the app keeps the seeds before it, and its trace counts them all.
        const ran = marquees(tui)
        const save = (name: string) => Effect.sync(() => shots.set(name, { text: tui.text(), timers: marquees(tui) - ran }))
        /** The frames of `count` marquee steps from now. */
        const steps = (name: string, count: number) =>
          Effect.gen(function* () {
            for (let at = 0; at < count; at++) {
              yield* save(`${name}-${at}`)
              yield* tui.advance(STEP_MS)
            }
          })
        yield* tui.until("the dock's counts", (frame) => countWords(monitorsOnly).every((count) => frame.join("\n").includes(count)))
        yield* tui.advance(200)
        yield* save("rest")
        // Down onto the tab line: the Subagents tab (no subagents) has no rows of its own.
        yield* tui.press({ name: "down" })
        // The dock holds the keys: its caret underlines the tab line's first tab. (At a phone's width the
        // tab line's own hints may give way to its counts, so the caret, not the hints, is the wait.)
        yield* tui.until("the dock", () => caretOnTabs(tui.frame()))
        yield* tui.advance(200)
        yield* save("tab-line")
        // → to the tab this seed walks, whose rows show without Down into them.
        const { tab, key } = walk(monitorsOnly)
        yield* tui.press({ name: "right" })
        yield* tui.until(`the ${tab}'s rows`, (frame) => lineOf(frame, key) !== "")
        yield* tui.advance(200)
        yield* save(tab)
        if (monitorsOnly) {
          // L1: the row moves a cell a step; the lead stays put.
          yield* steps(`${tab}-steps`, 48)
          // L3 (wide): the row shows and none moves: no marquee timer set.
          yield* tui.resize(140, 44)
          yield* tui.advance(2_000)
          yield* save("wide-automations")

          yield* tui.resize(45, 44)
          yield* tui.advance(500)
          return { shot: (name: string): Shot => Option.getOrElse(Option.fromUndefinedOr(shots.get(name)), () => ({ text: [], timers: -1 })), tui }
        }
        // L2 first, while the marquee rests at its start: a sideways wheel step right over the first row moves it four cells.
        const y = rowOf(tui.text(), JOB_KEY)
        yield* save("wheel-before")
        yield* tui.mouse({ action: "scroll", direction: "right", x: 10, y })
        yield* save("wheel-right")
        // Down onto the first row, shift+→ moves it four more.
        yield* tui.press({ name: "down" })
        yield* tui.until("the first row", (frame) => dock(frame).some((line) => /Enter (open|detail|output)/.test(line)))
        yield* save("row")
        yield* tui.press({ name: "right", shift: true })
        yield* save("shift-right")
        // Held: the marquee leaves it while the rows after it move.
        yield* steps("held", 12)
        // Six Downs on: the list's window leaves the first row out of view; its hold goes with it.
        for (let at = 0; at < 6; at++) yield* tui.press({ name: "down" })
        yield* tui.until("the first row out of view", (frame) => rowOf(frame, JOB_KEY) < 0)
        yield* tui.advance(200)
        yield* save("out")
        for (let at = 0; at < 6; at++) yield* tui.press({ name: "up" })
        yield* tui.until("the first row back", (frame) => rowOf(frame, JOB_KEY) >= 0)
        yield* steps("back", 12)
        // Away to the next tab and back: the list mounts afresh, its marquee at the row's own beginning.
        yield* tui.press({ name: "right" })
        yield* tui.advance(300)
        yield* tui.press({ name: "left" })
        yield* tui.until("the jobs' rows again", (frame) => lineOf(frame, JOB_KEY) !== "")
        yield* tui.advance(200)
        yield* save("jobs-again")
        // L1: the rows move a cell a step, their leads put.
        yield* steps(`${tab}-steps`, 44)
        // → to the Automations tab: its long alarm moves, the one that fits a phone's row never does.
        yield* tui.press({ name: "right" })
        yield* tui.until("the automations' rows", (frame) => lineOf(frame, WAKE_KEY) !== "" && lineOf(frame, SHORT_KEY) !== "")
        yield* tui.advance(200)
        yield* save("automations")
        yield* steps("automations-steps", 36)
        // L4: wide, the same rows show and none moves: no marquee timer set.
        yield* tui.resize(140, 44)
        yield* tui.advance(2_000)
        yield* save("wide-automations")
        yield* tui.press({ name: "left" })
        yield* tui.until("the jobs' rows wide", (frame) => lineOf(frame, JOB_KEY) !== "")
        yield* tui.advance(500)
        yield* save("wide-jobs")
        // Back to a phone: the same list's rows show again, and its timer comes with them.
        yield* tui.resize(45, 44)
        yield* tui.until("the jobs' rows again", (frame) => lineOf(frame, JOB_KEY) !== "")
        yield* tui.advance(200)
        yield* save("phones-again")

        return { shot: (name: string): Shot => Option.getOrElse(Option.fromUndefinedOr(shots.get(name)), () => ({ text: [], timers: -1 })), tui }
      }),
  )

/** The scenario at `seed`, played once a seed (the tests read the same run). */
const played = new Map<string, ReturnType<typeof play>>()
const scenario = (seed: number, monitorsOnly = false) => {
  const key = `${seed}:${monitorsOnly}`
  return Option.match(Option.fromUndefinedOr(played.get(key)), {
    onSome: (run) => run,
    onNone: () => {
      const run = play(seed, monitorsOnly)
      played.set(key, run)
      return run
    },
  })
}
const texts = (shot: (name: string) => Shot, name: string, count: number) => Array.from({ length: count }, (_, at) => shot(`${name}-${at}`).text)

seeded("L1: a phone's job row keeps its mark and name put and moves the rest so every word is read; an automation row that fits never moves", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { shot } = yield* scenario(seed)
    const rows = texts(shot, "jobs-steps", 44).map((frame) => lineOf(frame, JOB_KEY))
    // The lead never moves: the name in the same cells every step, its mark in the cell before it.
    expect(new Set(rows.map((line) => named(line, "Job 1"))).size).toBe(1)
    expect(new Set(rows.map(still)).size).toBe(1)
    expect(leadOf(rows[0]!)).toContain("Job 1 reads")
    expect(leadOf(rows[0]!)).toMatch(/^\s*\S \w{3} {2}Job 1 reads/)
    // The rest moves: the command's start at the rest, its end at the far end, the state and the time with them.
    const rest = rows.map(restOf)
    expect(rest.some((shown) => masked(shown).includes("bun run build"))).toBe(true)
    // The rest reads on to the command's end, its state and its time after it.
    expect(rest.some((shown) => masked(shown).includes("running"))).toBe(true)
    expect(rest.some((shown) => masked(shown).includes("started #"))).toBe(true)
    expect(new Set(rest.map(masked)).size).toBeGreaterThan(10)
    // The alarm that fits says all it says in every frame, in the same cells, while the long one moves.
    const alarms = texts(shot, "automations-steps", 36).map((frame) => lineOf(frame, SHORT_KEY))
    expect(new Set(alarms.map(masked)).size).toBe(1)
    expect(masked(alarms[0]!)).toMatch(/ok {2}wake · once {2}pending {2}in (#h )?##m$/)
    expect(new Set(texts(shot, "automations-steps", 36).map((frame) => masked(restOf(lineOf(frame, WAKE_KEY))))).size).toBeGreaterThan(2)
  }),
)

seeded("L2: a sideways step over a row, or shift+→ on the caret's row, moves it four cells and holds it; out of view and back, it moves again", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { shot } = yield* scenario(seed)
    const before = restOf(lineOf(shot("wheel-before").text, JOB_KEY))
    const after = restOf(lineOf(shot("wheel-right").text, JOB_KEY))
    expect(masked(after).startsWith(masked(before).slice(4))).toBe(true)
    expect(masked(after)).not.toBe(masked(before))
    // Held: the marquee leaves it while the rows after it move.
    const held = texts(shot, "held", 12).map((frame) => masked(restOf(lineOf(frame, JOB_KEY))))
    expect(new Set(held).size).toBe(1)
    expect(new Set(texts(shot, "held", 12).map((frame) => masked(restOf(lineOf(frame, NEXT_KEY))))).size).toBeGreaterThan(1)
    const row = restOf(lineOf(shot("row").text, JOB_KEY))
    const shifted = restOf(lineOf(shot("shift-right").text, JOB_KEY))
    expect(masked(shifted).startsWith(masked(row).slice(4))).toBe(true)
    expect(masked(shifted)).not.toBe(masked(row))
    expect(rowOf(shot("out").text, JOB_KEY)).toBe(-1)
    // Back in view it starts again from the marquee's own place: it moves.
    expect(new Set(texts(shot, "back", 12).map((frame) => masked(restOf(lineOf(frame, JOB_KEY))))).size).toBeGreaterThan(2)
  }),
)

seeded("L3: one marquee timer for a tab's list of rows at 250 ms, none while the dock is hidden or no row moves", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { shot } = yield* scenario(seed)
    // Hidden, or the Subagents tab with no rows: no timer.
    expect(shot("rest").timers).toBe(0)
    expect(shot("tab-line").timers).toBe(0)
    // The jobs' rows on screen: one timer for the whole list, however many rows move.
    expect(shot("jobs").timers).toBe(1)
    expect(shot("held-11").timers).toBe(1)
    // The list mounted again (through the next tab and back): one timer each, and no more through its steps.
    expect(shot("jobs-again").timers).toBe(3)
    expect(shot("jobs-steps-43").timers).toBe(3)
    // The automations' list, mounted in the jobs' place: one more, and only one.
    expect(shot("automations").timers).toBe(4)
    expect(shot("automations-steps-35").timers).toBe(4)
    // Wide: none set.
    expect(shot("wide-automations").timers).toBe(4)
    expect(shot("wide-jobs").timers).toBe(4)
    // Back on a phone with the rows shown: one more.
    expect(shot("phones-again").timers).toBe(5)
  }),
)

seeded("L4: a wide terminal draws the rows exactly as it did before", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { shot } = yield* scenario(seed)
    const jobs = shot("wide-jobs").text
    const wakes = shot("wide-automations").text
    const wakeRow = wakes.find((line) => /[●◆◇○] ok\s+wake · once/.test(line)) ?? ""
    expect(framed(ahead(lineOf(jobs, JOB_KEY)))).toBe(WIDE.jobs)
    expect(framed(ahead(wakeRow))).toBe(WIDE.wakes)
  }),
)

seeded("L1 and L3 on the Automations tab with a monitor: a phone's monitor row moves whole, and a wide one shows still", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { shot } = yield* scenario(seed, true)
    const rows = texts(shot, "automations-steps", 48).map((frame) => lineOf(frame, MONITOR.slice(0, 12)))
    expect(new Set(rows.map((line) => named(line, "gh pr checks"))).size).toBe(1)
    expect(new Set(rows.map(still)).size).toBe(1)
    expect(leadOf(rows[0]!)).toMatch(/^\s*\S +gh pr checks/)
    expect(new Set(rows.map(restOf).map(masked)).size).toBeGreaterThan(10)
    expect(shot("automations").timers).toBe(1)
    expect(shot("automations-steps-47").timers).toBe(1)
    // Wide: the row shows and none moves, no timer set.
    expect(shot("wide-automations").timers).toBe(1)
    expect(framed(ahead(lineOf(shot("wide-automations").text, MONITOR.slice(0, 12))))).toBe(WIDE.monitor)
  }),
)

App.closeTest()
