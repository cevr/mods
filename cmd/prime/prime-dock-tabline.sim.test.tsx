// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock's tab line on a phone (owner, 2026-12-07, by a recording at a phone's width: "maybe we could do like a
// sort of a marquee effect where it kind of just scrolls horizontally so we can see everything and also give the
// ability to scroll horizontally. And then also when pressing, let's say, the tab, it shows what's there in the
// mobile view."). On the simulated TUI (sim-tui/): the fork's real TUI with Prime and the escape plugin loaded by
// path, in front of the server double, on a virtual clock. The root starts twelve background workers, the wake
// server's stand-in answers ten running jobs, three alarms, two monitors and two unread notices, so every tab has
// rows: `◆ 12 subagents  ·  10 jobs  ·  5 automations · 2 notices` in full words.
//
// L1: at 55, 45, 38 and 30 columns the line draws every tab's count whole, or an arrow at the edge it is cut at; the
// counts keep the line's one order and their own numbers, and the caret's tab reads whole and underlined. L2: a click
// on a count the narrow line shows opens its tab, rows and all. L3: the hints give way before any tab: at a phone's
// width every count shows while the hint line may be cut or gone. L4: a wide terminal reads the full words.
import { Effect, Option, Schema } from "effect"
import type { JobShown } from "@dotfiles/opencode-wake/job"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import { litWords } from "./dock-lit.ts"
import * as App from "../../sim-tui/app.ts"
import { MODEL_REF, type Model, type Rpc, stall, subagent, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-tabline.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 140, height: 50 }

App.bootTest(BOOT)

const ASK = "Start twelve parsers and watch all the automations."
const STARTED = "All of it is on."
const WIDTHS = [55, 45, 38, 30] as const
const WORKERS = Array.from({ length: 12 }, (_, at) => ({ id: `call_w${at}`, title: `Parser ${at + 1} fix`, brief: `Worker brief ${at + 1}.`, working: `Reading parser ${at + 1}` }))
const JOBS = Array.from({ length: 10 }, (_, at) => ({ id: `jb0${at + 1}`, note: `Job ${at + 1} reads the build`, command: `bun run build ${at + 1}` }))
const ALARMS = [1, 2, 3].map((at) => ({ id: `wk0${at}`, kind: "alarm" as const, dueAt: App.EPOCH + at * 600_000, setAt: App.EPOCH, note: `Alarm ${at} check the deploy`, mode: "wake" as const }))
const MONITORS = [1, 2].map((at) => ({ id: `mn0${at}`, kind: "monitor" as const, dueAt: App.EPOCH + at * 7_200_000, setAt: App.EPOCH, note: "watch", mode: "wake" as const, command: `gh pr checks ${at} --watch`, intervalSeconds: 60 }))

const Session = Schema.Struct({ sessionID: Schema.String })
/** The wake server's stand-in: ten jobs, five automations and two unread notices. */
const rpc: Rpc = (call) => {
  if (call.rpcID !== WAKES.id) return Option.none()
  if (call.method === "pending")
    return Option.some({ now: App.EPOCH, entries: [...ALARMS, ...MONITORS], notices: [{}, {}] })
  if (call.method !== "jobs") return Option.none()
  return Schema.decodeUnknownOption(Session)(call.input).pipe(
    Option.map(({ sessionID }) => ({
      now: App.EPOCH,
      jobs: JOBS.map((each) => ({ ...each, sessionID, cwd: "/nonexistent/loop-probe-x", setAt: App.EPOCH, startedAt: App.EPOCH, logTail: "", state: "running" }) satisfies JobShown),
    })),
  )
}

const model: Model = ({ text: prompt, step }) => {
  if (prompt === ASK)
    return (
      [
        WORKERS.map((worker) => subagent({ id: worker.id, input: { agent: "general", description: worker.title, prompt: worker.brief, background: true }, title: worker.title, agent: "general", model: MODEL_REF })),
        [text(STARTED)],
      ][step] ?? []
    )
  const worker = WORKERS.find((each) => prompt.includes(each.brief))
  if (worker && step === 0) return [text(worker.working), stall]
  return []
}

/** The dock's tab line: the row that counts the subagents. */
const tabLine = (frame: ReadonlyArray<string>) => frame.find((line) => /◆ \d+ sub/.test(line)) ?? ""
/** Everything from the tab line down: the dock's rows and its hint line. */
const dock = (frame: ReadonlyArray<string>) => frame.slice(Math.max(0, frame.indexOf(tabLine(frame))))
const holds = (frame: ReadonlyArray<string>) => dock(frame).some((line) => /←\/→ tabs|Enter detail|Down rows|Esc back/.test(line))
const cellsOf = (text: string) => [...text].length
/** The count of a tab on the line: a number with its word, whole. */
const COUNTS: ReadonlyArray<{ readonly tab: string; readonly full: string; readonly short: RegExp }> = [
  { tab: "subagents", full: "12 subagents", short: /^\d+ sub$/ },
  { tab: "jobs", full: "10 jobs", short: /^\d+ job$/ },
  { tab: "automations", full: "5 automations", short: /^\d+ auto$/ },
]
/** A line's counts and its marks, by their words. */
const drawn = (line: string) => [...line.matchAll(/\d+ (?:subagents?|sub|jobs?|job|automations?|auto|notices?|notice)\b/g)].map((match) => match[0])
/** The line's parts without its lead or its arrows: each a count and its word, whole. */
const parts = (line: string) => line.replace("◆ ", "").replaceAll("◀", "").replaceAll("▶", "").split(/ {2}· {2}| · /).map((part) => part.trim()).filter(Boolean)

type Shot = { readonly text: ReadonlyArray<string>; readonly lit: ReadonlyArray<string> }
/** The line's cell where `words` starts, to click it. */
const cellOf = (frame: ReadonlyArray<string>, words: string) => {
  const line = tabLine(frame)
  return Array.from(line.slice(0, line.indexOf(words))).length + 1
}

const play = (seed: number) =>
  App.seed(BOOT, { key: "prime-dock-tabline", seed, model, title: () => "parsers", rpc }, (tui) =>
    Effect.gen(function* () {
      const shots = new Map<string, Shot>()
      const save = (name: string) =>
        Effect.sync(() => shots.set(name, { text: tui.text(), lit: litWords(tui.frame()) }))
      yield* tui.type(ASK)
      yield* tui.press({ name: "enter" })
      yield* tui.until("the dock's counts", (frame) => frame.join("\n").includes(STARTED) && frame.join("\n").includes("12 subagents") && frame.join("\n").includes("10 jobs") && frame.join("\n").includes("5 automations"), 30_000)
      yield* tui.advance(500)
      yield* save("140")
      yield* tui.press({ name: "down" })
      yield* tui.until("the dock's keys", holds)
      for (const width of WIDTHS) {
        yield* tui.resize(width, 50)
        yield* tui.advance(500)
        // The caret back on the line's first tab, then → through every tab the line draws or hides.
        yield* tui.press({ name: "escape" })
        yield* tui.advance(200)
        yield* tui.press({ name: "down" })
        yield* tui.advance(300)
        for (let at = 0; at < 3; at++) {
          yield* save(`${width}:${at}`)
          yield* tui.press({ name: "right" })
          yield* tui.advance(300)
        }
      }
      // A click on the automations count at 45 opens its tab, rows and all.
      yield* tui.resize(45, 50)
      yield* tui.advance(300)
      const x = cellOf(tui.text(), "auto")
      const y = tui.text().findIndex((line) => /◆ \d+ sub/.test(line))
      yield* tui.mouse({ action: "move", x: x + 2, y })
      yield* tui.advance(200)
      yield* tui.mouse({ action: "down", x: x + 2, y })
      yield* tui.mouse({ action: "up", x: x + 2, y })
      // A click that misses leaves the dock where it was: the law reads what it opened, not whether the click landed.
      yield* tui.until("the automations tab", (frame) => dock(frame).some((line) => line.includes("Alarm 1 check")), 3_000).pipe(Effect.ignore)
      yield* tui.advance(300)
      yield* save("clicked")
      return (name: string): Shot => shots.get(name) ?? { text: [], lit: [] }
    }),
  )

const played = new Map<number, Effect.Success<ReturnType<typeof play>>>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: (run) => Effect.succeed(run),
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })
/** The frames of one width, as the caret walks the tabs. */
const walk = (shot: (name: string) => Shot, width: number) => [0, 1, 2].map((at) => ({ ...shot(`${width}:${at}`), line: tabLine(shot(`${width}:${at}`).text) }))

seeded("L1: at 55, 45, 38 and 30 columns every tab's count is whole or marked, in the line's one order, the caret's tab whole and underlined", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shot = yield* scenario(seed)
    for (const width of WIDTHS) {
      const frames = walk(shot, width)
      const order = drawn(frames[0]!.line).filter((words) => !words.includes("notice"))
      // No count's number changes and no tab is drawn twice: the counts are the three tabs' own, in their one order.
      expect(order.map((words) => words.split(" ")[0]), `${width}: ${frames[0]!.line}`).toEqual(["12", "10", "5"])
      for (const frame of frames) {
        expect(cellsOf(frame.line), `${width}: ${frame.line}`).toBeLessThanOrEqual(width)
        // One tab's count, or the arrow at the edge that cut it away, for every tab.
        for (const { short } of COUNTS) {
          const whole = parts(frame.line).some((part) => short.test(part))
          const marked = frame.line.includes("◀") || frame.line.includes("▶")
          expect({ width, words: short.source, drawn: whole || marked }, `${width}: ${frame.line}`).toEqual({ width, words: short.source, drawn: true })
        }
        // Every count shown keeps its number whole.
        for (const words of drawn(frame.line)) expect(words).toMatch(/^\d+ /)
      }
      // The caret's tab reads whole and underlined, whichever the line had to cut.
      for (const frame of frames) {
        const lit = frame.lit[0] ?? ""
        expect(lit, `${width}: ${frame.line} lit ${frame.lit.join(" | ")}`).toMatch(/^\d+ (subagents?|sub|jobs?|job|automations?|auto)$/)
        expect(frame.line).toContain(lit)
      }
    }
  }),
)

seeded("L2: a click on a count the narrow line shows opens its tab, rows and all", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shot = yield* scenario(seed)
    const clicked = shot("clicked")
    expect(dock(clicked.text).some((line) => line.includes("Alarm 1 check"))).toBe(true)
    expect(clicked.lit.some((words) => /^\d+ automations?$|^\d+ auto$/.test(words))).toBe(true)
  }),
)

seeded("L3: the hints give way before any tab: at a phone's width every count shows while the hint line may be cut or gone", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shot = yield* scenario(seed)
    for (const width of WIDTHS) {
      const line = tabLine(shot(`${width}:0`).text)
      // Every tab's count is drawn whole while the line has room for it, the hints taking only what is left.
      for (const { short } of COUNTS) expect(parts(line).some((part) => short.test(part)), `${width}: ${line}`).toBe(true)
    }
  }),
)

seeded("L4: a wide terminal reads the full words, cell for cell", ({ seed, expect }) =>
  Effect.gen(function* () {
    const shot = yield* scenario(seed)
    expect(tabLine(shot("140").text).trimEnd()).toBe(" ◆ 12 subagents  ·  10 jobs  ·  5 automations · 2 notices")
    expect(shot("140").lit).toEqual([])
  }),
)

App.closeTest()
