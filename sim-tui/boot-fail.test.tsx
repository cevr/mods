// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A boot that fails its check (past its CPU, here a limit of 0 ms) closes the app it started: the file's next boot
// (its first seed's) starts a fresh app, alone, and the seed drives that app. Before, the failed boot's app stayed
// up: the next boot saw the old app's route plugin, took it for its own, and the seed navigated the old app while the
// frames came from the new one, so a seed after a slow boot waited on the lobby (model-next-tui at load 38).
import { expect } from "bun:test"
import { Effect, Option } from "effect"
import * as App from "./app.ts"
import { effectTest } from "./effect-test.ts"
import { router } from "./route/registry.ts"
import { type Model, text } from "./server.ts"
import { hangGuard } from "../tests/hang-guard.ts"

const FILE = "sim-tui/boot-fail.test.tsx"
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 100, height: 30 }
// Settled: 3 of its 12 cores busy, between any two reads too.
const reads = { at: 0 }
const settled: Effect.Effect<App.HostRead> = Effect.sync(() => {
  reads.at += 1_000
  return { load: 3, cores: 12, busyMs: 3 * reads.at, totalMs: 12 * reads.at }
})
const model: Model = ({ step }) => [[text("Done.")]][step] ?? []

effectTest(
  "a boot past its CPU on a settled host fails, saying so, and closes its app: no route plugin's navigate is left for the next boot",
  Effect.flip(App.bootWithin(BOOT, 0, settled)).pipe(
    Effect.map((error) => {
      expect(error.message).toContain("past the 0 ms of CPU a boot has")
      expect(Option.isNone(router().navigate)).toBe(true)
    }),
  ),
  hangGuard("installer"),
)

effectTest(
  "after it, a seed boots a fresh app and drives it: the session it opens is the one on screen",
  App.seed(BOOT, { key: "boot-fail", seed: 1, model }, (tui) =>
    Effect.gen(function* () {
      const opened = tui.server.session({ title: "After the failed boot" })
      yield* tui.navigate(opened)
      yield* tui.until("the opened session", (shown) => shown.join("\n").includes("After the failed boot"))
    }),
  ),
  hangGuard("installer"),
)

App.closeTest()
