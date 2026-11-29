// A shell registry the client cannot read is no answer, on the simulated TUI (sim-tui/): with the double refusing
// every shell.list (a 503, as a server not ready or restarting answers), the client's list of shells stays empty, and
// an empty list it never read says nothing is gone. A worker the owner says runs or continues on its shell stays
// counted and listed: only a registry the host answered drops a worker whose shell it no longer lists
// (cmd/prime/prime-dock-lost-shell.sim.test.tsx). The real counterpart: tests/settle-child-attempts.test.ts, whose
// replayed rows read a child waiting on its live shell. Its own file, so no earlier seed's read of the registry is in
// the client when the first seed starts.
import { expect } from "bun:test"
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { CONTINUES, play, RUNS } from "./lost-shell-world.ts"

const FILE = "cmd/prime/prime-dock-registry-unread.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 140, height: 40 }
App.bootTest(BOOT)

seeded("a worker the owner says runs on its shell stays counted and listed while the shell registry cannot be read", () =>
  play(BOOT, "unread-running", RUNS, { lose: false, shellList: "refused" }).pipe(
    Effect.tap((seen) => Effect.sync(() => expect(seen).toEqual({ counted: true, listed: true, row: expect.stringMatching(/running bash b17-m2b\.sh/) }))),
  ),
)

seeded("a worker the owner says continues on its shell stays counted and listed while the shell registry cannot be read", () =>
  play(BOOT, "unread-continuing", CONTINUES, { lose: false, shellList: "refused" }).pipe(
    Effect.tap((seen) => Effect.sync(() => expect(seen).toMatchObject({ counted: true, listed: true }))),
  ),
)

App.closeTest()
