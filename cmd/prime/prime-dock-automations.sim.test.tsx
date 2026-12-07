// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock's one Automations tab, on the simulated TUI (sim-tui/): the fork's
// real TUI with Prime loaded by path, in front of the server double, on a
// virtual clock. The wake server's stand-in answers two alarms and a monitor
// at different times, so the one tab holds three rows of both kinds in next-time
// order, and its count is that list's length. A click on the count gives the
// dock the keys on it; ctrl+d on a row of either kind cancels that row, and the
// line's count follows. The line names one automation tab, never "wake" or
// "monitor" as a tab.
import { Effect, Option, Schema } from "effect"
import type { JobShown } from "@dotfiles/opencode-wake/job"
import { WAKES } from "@dotfiles/opencode-wake/wake"
import { litWords } from "./dock-lit.ts"
import * as App from "../../sim-tui/app.ts"
import { type Model, type Rpc, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-automations.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 140, height: 30 }

App.bootTest(BOOT)

const SOON = "ALARM-SOON check the build"
const LATER = "ALARM-LATER rotate the keys"
const WATCH = "MONITOR-COMMAND probe the service"
/** The monitor's words as its row starts them: a wide row cuts a long name at 32 cells. */
const WATCH_KEY = "MONITOR-COMMAND probe the servi"
const model: Model = () => [text("Done.")]

/** A pending automation the stand-in answers: an alarm's note, or a monitor's command. */
type Pending = {
  readonly id: string
  readonly kind: "alarm" | "monitor"
  readonly dueAt: number
  readonly note: string
  readonly mode: "wake"
  readonly command?: string
  readonly intervalSeconds?: number
}
/** The entries by id: the soonest alarm, an alarm an hour out, and a monitor between them. */
const ENTRIES: ReadonlyArray<Pending> = [
  { id: "wk03", kind: "alarm", dueAt: App.EPOCH + 30 * 60_000, note: SOON, mode: "wake" },
  { id: "mn01", kind: "monitor", dueAt: App.EPOCH + 45 * 60_000, note: "watch", mode: "wake", command: WATCH, intervalSeconds: 60 },
  { id: "wk01", kind: "alarm", dueAt: App.EPOCH + 60 * 60_000, note: LATER, mode: "wake" },
]
const Session = Schema.Struct({ sessionID: Schema.String })
const Cancel = Schema.Struct({ id: Schema.String })

/** The wake server's stand-in: the entries still pending, and a cancel that takes one out. */
const rpcOf = (pending: Array<Pending>): Rpc => (call) => {
  if (call.rpcID !== WAKES.id) return Option.none()
  if (call.method === "pending")
    return Option.some({ now: App.EPOCH, entries: pending.map((entry) => ({ setAt: App.EPOCH, ...entry })), notices: [] })
  if (call.method === "cancel") {
    const cancellation = Schema.decodeUnknownOption(Cancel)(call.input)
    if (Option.isNone(cancellation)) return Option.some({ outcome: "refused", reason: "no id" })
    const { id } = cancellation.value
    const at = pending.findIndex((entry) => entry.id === id)
    if (at < 0) return Option.some({ outcome: "refused", reason: "gone" })
    pending.splice(at, 1)
    return Option.some({ outcome: "cancelled", ids: [id] })
  }
  if (call.method !== "jobs") return Option.none()
  return Schema.decodeUnknownOption(Session)(call.input).pipe(
    Option.map(({ sessionID }) => ({
      now: App.EPOCH,
      jobs: [
        { id: "jb01", sessionID, note: "JOB-NOTE run the suite", command: "bun test", cwd: "/nonexistent/loop-probe-x", setAt: App.EPOCH, startedAt: App.EPOCH, logTail: "", state: "running" } satisfies JobShown,
      ],
    })),
  )
}

type Shot = { readonly text: ReadonlyArray<string>; readonly frame: App.Frame }
const DOCK = "subagents"
const dockLine = (frame: ReadonlyArray<string>) => frame.find((line) => line.includes(DOCK)) ?? ""
/** Everything from the tab line down: the dock's rows and its hint line. */
const dock = (frame: ReadonlyArray<string>) => frame.slice(Math.max(0, frame.indexOf(dockLine(frame))))
const holds = (frame: ReadonlyArray<string>) => dock(frame).some((line) => /Enter (detail|output)|←\/→/.test(line))
const rowOf = (frame: ReadonlyArray<string>, words: string) => frame.findIndex((line) => line.includes(words))
/** The dock's rows under its tab line (which leads with the subagents' diamond too). */
const rowsOf = (frame: ReadonlyArray<string>) => dock(frame).slice(1).filter((line) => /^ [◆◇] /.test(line))
/** The count of the one tab, as the line draws it: `3 automations`. */
const TAB = / \d+ automations?(?: |$)/
/** The label's cell on the tab line, to click it. */
const cellOf = (frame: ReadonlyArray<string>, words: string) => {
  const y = frame.findIndex((line) => line.includes(words))
  const line = frame[y] ?? ""
  return { x: Array.from(line.slice(0, line.indexOf(words))).length + 1, y }
}

const play = (seed: number) => {
  const seedPending: Array<Pending> = ENTRIES.map((entry) => ({ ...entry }))
  return App.seed(BOOT, { key: "prime-dock-automations", seed, model, rpc: rpcOf(seedPending) }, (tui) =>
    Effect.gen(function* () {
      const pending = seedPending
      const shots = new Map<string, Shot>()
      const lits = new Map<string, ReadonlyArray<string>>()
      const save = (name: string) =>
        Effect.sync(() => {
          shots.set(name, { text: tui.text(), frame: tui.frame() })
          lits.set(name, litWords(tui.frame()))
        })
      const until = (what: string, ready: (frame: ReadonlyArray<string>) => boolean) => tui.until(what, ready, 10_000)
      yield* until("the dock's counts", (frame) => TAB.test(dockLine(frame)) && dockLine(frame).includes("JOB") === false && dockLine(frame).includes("1 job"))
      yield* tui.advance(500)
      yield* save("rest")
      // A click on the automations count gives the dock the keys on it: its three rows, soonest first.
      const at = cellOf(tui.text(), "3 automations")
      yield* tui.mouse({ action: "move", ...at })
      yield* tui.advance(200)
      yield* tui.mouse({ action: "down", ...at })
      yield* tui.mouse({ action: "up", ...at })
      yield* until("the automations tab", (frame) => holds(frame) && rowOf(frame, SOON) >= 0 && rowOf(frame, WATCH_KEY) >= 0 && rowOf(frame, LATER) >= 0)
      yield* tui.advance(300)
      yield* save("tab")
      // Down onto the soonest alarm's row; ctrl+d cancels it, the list and the count follow.
      yield* tui.press({ name: "down" })
      yield* until("the first row", (frame) => dock(frame).some((line) => line.includes("Enter detail")))
      yield* save("alarm-row")
      yield* tui.press({ name: "d", ctrl: true })
      yield* until("the alarm gone", (frame) => rowOf(frame, SOON) < 0 && / 2 automations /.test(dockLine(frame)))
      yield* tui.advance(300)
      yield* save("alarm-cancelled")
      // The caret stayed on the first row, which is now the monitor's (the alarm's row went); ctrl+d cancels it too.
      yield* until("the monitor's row", (frame) => dock(frame).some((line) => line.includes("Ctrl+D cancel")) && rowOf(frame, WATCH_KEY) >= 0)
      yield* save("monitor-row")
      yield* tui.press({ name: "d", ctrl: true })
      yield* until("the monitor gone", (frame) => rowOf(frame, WATCH_KEY) < 0 && / 1 automation /.test(dockLine(frame)))
      yield* tui.advance(300)
      yield* save("monitor-cancelled")
      return { shot: (name: string): Shot => shots.get(name) ?? { text: [], frame: { lines: [] } }, lit: (name: string) => lits.get(name) ?? [], pending }
    }),
  )
}

type Run = Effect.Success<ReturnType<typeof play>>
/** The seed's run, played once and kept: its frames, its cancels and the entries its stand-in went on answering. */
const played = new Map<number, Run>()
const scenario = (seed: number) =>
  Option.match(Option.fromUndefinedOr(played.get(seed)), {
    onSome: (run) => Effect.succeed(run),
    onNone: () => play(seed).pipe(Effect.tap((run) => Effect.sync(() => played.set(seed, run)))),
  })

seeded("the dock's line names one automations tab, its count the list's length", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { shot } = yield* scenario(seed)
    const rest = shot("rest").text
    expect(dockLine(rest)).toMatch(/^ ◆ 0 subagents {2}· {2}1 job {2}· {2}3 automations$/)
    expect(dockLine(rest)).not.toMatch(/\bwakes?\b|\bmonitors?\b/)
    for (const name of ["tab", "alarm-cancelled", "monitor-cancelled"]) expect(dockLine(shot(name).text)).not.toMatch(/\bwakes?\b|\bmonitors?\b/)
  }),
)

seeded("a click on its count opens the one tab, holding every pending alarm and monitor in next-time order", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { shot, lit } = yield* scenario(seed)
    expect(lit("tab")).toEqual(["3 automations"])
    const frame = shot("tab").text
    const rows = rowsOf(frame)
    expect(rows).toHaveLength(3)
    expect([rows[0], rows[1], rows[2]].map((line) => [SOON, WATCH_KEY, LATER].findIndex((word) => line!.includes(word)))).toEqual([0, 1, 2])
    // Each row keeps the words that tell its kind: the alarm's mode and repeat, the monitor's state and that it never checked.
    expect(rows[0]).toContain("wake \u00b7 once")
    expect(rows[2]).toContain("wake \u00b7 once")
    expect(rows[1]).toContain("watching")
    expect(rows[1]).toContain("not checked yet")
  }),
)

seeded("ctrl+d on a row of either kind cancels that row, and the line's count follows", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { shot, lit, pending } = yield* scenario(seed)
    expect(pending.map((entry) => entry.id)).toEqual(["wk01"])
    expect(lit("monitor-row").some((words) => words.includes("MONITOR"))).toBe(true)
    expect(lit("alarm-row").some((words) => words.includes(SOON))).toBe(true)
    expect(dockLine(shot("alarm-cancelled").text)).toMatch(/ 2 automations /)
    expect(shot("alarm-cancelled").text.join("\n")).not.toContain(SOON)
    expect(dockLine(shot("monitor-cancelled").text)).toMatch(/ 1 automation /)
    expect(shot("monitor-cancelled").text.join("\n")).not.toContain(WATCH_KEY)
    expect(shot("monitor-cancelled").text.join("\n")).toContain(LATER)
  }),
)

App.closeTest()
