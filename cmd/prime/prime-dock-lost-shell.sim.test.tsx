// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// The dock counts and lists what is alive now, on the simulated TUI (sim-tui/): a worker whose turn waits on a
// blocking shell call stands on that shell. When the shell's end is lost (it leaves the host's shell registry, as a
// shell that died does, or one a restarted server never had, while its call is never answered and the owner's answer
// still says the worker runs or continues on its shell), the worker leaves the dock's count and its rows; a worker
// whose shell still runs stays, its run thirty hours old. The owner's answer (the server's child-rows RPC) is the
// test's stand-in, so each case says what that answer claims; after a restart the new server's answer is read afresh
// (the sim cannot drop its client's event stream, so the restart is the owner's new answer and the registry's loss).
// An answer is judged by the registry as it stood when it arrived: a shell lost after it stays the answer's until a
// newer answer replaces it (the answer shown stays through a refetch). A registry the client has not read is no
// answer (mods/subagents works.ts `lostShell`); the TUI cannot show the dock before its location's registry is read,
// so that case is read off the owner's rows in cmd/kernel/settle-child-attempts.sim.test.ts.
// The stale row this answers: a worker listed `running bash …` 432 hours after its shell was gone.
import { expect } from "bun:test"
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { CONTINUES, GONE, HOUR, play, playRefetch, RUNS } from "./lost-shell-world.ts"

const FILE = "cmd/prime/prime-dock-lost-shell.sim.test.tsx"
const { seeded } = App.runner(FILE, 1)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime", "cmd/escape"], width: 140, height: 40 }
App.bootTest(BOOT)

seeded("a worker whose turn waits on a shell that is gone leaves the dock's count and rows, though the owner says it runs", () =>
  play(BOOT, "lost-running", RUNS, { lose: true }).pipe(Effect.tap((seen) => Effect.sync(() => expect(seen).toEqual(GONE)))),
)

seeded("after a restart, a worker the new server still says runs (its session left busy), on a shell it never had, leaves the rows too", () =>
  play(BOOT, "lost-restart", RUNS, { lose: true, restart: RUNS }).pipe(Effect.tap((seen) => Effect.sync(() => expect(seen).toEqual(GONE)))),
)

seeded("a worker the owner says continues on its shell leaves once the registry lists none of its shells", () =>
  play(BOOT, "lost-continuing", CONTINUES, { lose: true }).pipe(Effect.tap((seen) => Effect.sync(() => expect(seen).toEqual(GONE)))),
)

seeded("a worker whose shell still runs stays counted and listed, its run thirty hours old", () =>
  play(BOOT, "long-shell", RUNS, { lose: false, age: 30 * HOUR }).pipe(
    Effect.tap((seen) =>
      Effect.sync(() => expect(seen).toEqual({ counted: true, listed: true, row: expect.stringMatching(/running bash b17-m2b\.sh · 30h/) })),
    ),
  ),
)

seeded("the answer shown stays through its shell's loss until a newer answer replaces it, which then drops the worker", () =>
  playRefetch(BOOT, "refetch", CONTINUES).pipe(
    Effect.tap((seen) =>
      Effect.sync(() => {
        expect(seen.standing).toMatchObject({ counted: true, listed: true })
        expect(seen.answered).toEqual(GONE)
      }),
    ),
  ),
)

App.closeTest()
