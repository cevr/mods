// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A held start's row on the dock says how long is left, not a clock time, on the simulated TUI (sim-tui/): the fork's
// real TUI with Prime loaded by path, in front of the server double, on a virtual clock. The root holds one latched
// implementor whose hold opens 90 seconds on: its row reads its recorded cause, `held: all pool accounts are held · 2m
// left` (minutes round up),
// and once the clock moves 40 seconds, `50s left`. The root's transcript holds no call that started it, as a TUI opened
// later reads it, so the row's unit is the one its step has on the host's ledger (sim-tui/dock-ledger.ts). A finished
// child listed by ctrl+o is named the same way, though the ledger gives an ended child's step only when asked for it.
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { dockLedger } from "../../sim-tui/dock-ledger.ts"
import { type Model, stall, text } from "../../sim-tui/server.ts"

const FILE = "cmd/prime/prime-dock-held.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 120, height: 30 }

App.bootTest(BOOT)

const GO = "Hold one unit."
const SECOND = 1_000
const model: Model = ({ step }) => [[text("Held."), stall]][step] ?? []

const has = (shown: string) => (frame: ReadonlyArray<string>) => frame.join("\n").includes(shown)
/** The held unit's row: the line that names it. */
const heldRow = (frame: ReadonlyArray<string>) => frame.find((line) => line.includes("wake-scan") && /[●◆○]──/.test(line))?.trim() ?? ""

const play = (seed: number) => {
  const ledger = dockLedger()
  return App.seed(BOOT, { key: "prime-dock-held", seed, model, title: () => "held", rpc: ledger.rpc }, (tui) =>
    Effect.gen(function* () {
      yield* tui.type(GO)
      yield* tui.press({ name: "enter" })
      yield* tui.until("the root answered", has("Held."))
      const at = tui.server.clock()
      const latch = { hold: "rate-limit", reason: "all pool accounts are held", opensAt: at + 90 * SECOND, at }
      const child = tui.server.session({ title: "Scan once per wake", parentID: tui.sessionID, agent: "implementor", metadata: () => ({ latch }) })
      tui.server.updateMetadata(child, (metadata) => metadata)
      ledger.runs({ child, role: "implementor", unit: "wake-scan", round: 1 })
      const old = tui.server.session({ title: "Read the old wakes", parentID: tui.sessionID, agent: "implementor", metadata: () => ({}) })
      tui.server.updateMetadata(old, (metadata) => metadata)
      ledger.ran({ child: old, role: "implementor", unit: "wake-old", round: 1 })
      yield* tui.until("the held row", (frame) => heldRow(frame).includes("held:"), 30_000)
      const before = heldRow(App.textOf(tui.frame()))
      yield* tui.advance(40 * SECOND)
      yield* tui.until("the held row counted down", (frame) => heldRow(frame).includes("50s left"), 30_000)
      const after = heldRow(App.textOf(tui.frame()))
      yield* tui.press({ name: "down" })
      yield* tui.press({ name: "o", ctrl: true })
      yield* tui.until("the finished child listed by its unit", has("wake-old"), 30_000)
      return { before, after }
    }),
  )
}

seeded("a held start's row says how long is left and counts down as the clock moves, never a clock time", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { before, after } = yield* play(seed)
    expect(before).toMatch(/held: all pool accounts are held · 2m left$/)
    expect(after).toMatch(/held: all pool accounts are held · 50s left$/)
    expect(`${before}\n${after}`).not.toMatch(/until|\d\d:\d\d/)
  }),
)

App.closeTest()
