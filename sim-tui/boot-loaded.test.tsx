// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A boot past its CPU on a loaded host passes, reported and not judged: on a host past its cores the same boot
// takes more CPU (sim/seed.ts `cpuVerdict`), and a deep run at load 40-51 failed three files on boots of 4.0-4.3 s
// that took 2.7-3.0 s at load 8. A host whose cores are all busy through the boot is loaded too, while its 1-minute
// load still lags: a deep run just started failed prime-escape's boot at load 8.2 (2026-12-31). The app a boot leaves
// is the file's: a seed drives it.
import { expect } from "bun:test"
import { Effect, Option } from "effect"
import * as App from "./app.ts"
import { effectTest } from "./effect-test.ts"
import { router } from "./route/registry.ts"
import { type Model, text } from "./server.ts"
import { hangGuard } from "../tests/hang-guard.ts"

const FILE = "sim-tui/boot-loaded.test.tsx"
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 100, height: 30 }
const model: Model = ({ step }) => [[text("Done.")]][step] ?? []

const reads = { at: 0 }
const lagging: Effect.Effect<App.HostRead> = Effect.sync(() => {
  reads.at += 1_000
  return { load: 8.2, cores: 12, busyMs: 12 * reads.at, totalMs: 12 * reads.at }
})

effectTest(
  "a boot past its CPU while every core is busy passes, reported, though the 1-minute load has not caught up",
  App.bootWithin({ ...BOOT, file: `${FILE} (lagging)` }, 0, lagging).pipe(Effect.map((app) => expect(Option.isSome(router().navigate) && app.options.width === BOOT.width).toBe(true))),
  hangGuard("installer"),
)

effectTest(
  "a boot past its CPU on a loaded host passes, reported, not judged",
  App.bootWithin(BOOT, 0, Effect.succeed({ load: 48, cores: 12, busyMs: 0, totalMs: 0 })).pipe(
    Effect.map((app) => {
      expect(app.options.file).toBe(FILE)
      expect(Option.isSome(router().navigate)).toBe(true)
    }),
  ),
  hangGuard("installer"),
)

effectTest(
  "a seed drives the app that boot started",
  App.seed(BOOT, { key: "boot-loaded", seed: 1, model }, (tui) =>
    Effect.gen(function* () {
      const opened = tui.server.session({ title: "After the loaded boot" })
      yield* tui.navigate(opened)
      yield* tui.until("the opened session", (shown) => shown.join("\n").includes("After the loaded boot"))
    }),
  ),
  hangGuard("installer"),
)

App.closeTest()
