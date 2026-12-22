// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A background shell's stop notice after a turn that ran a command and thought, at verbosity low (the default), on the
// simulated TUI (sim-tui/) at 120 columns, the owner's recording's shape among them (sim-tui/stop-notices.ts): the
// turn's work and every notice after it are one stretch, so the notice counts in the host's one activity row
// (`+ 1 command, 1 thought, 1 shell finished`, mods/prime/notices.ts `activityWords`), across the turn's end, whose
// time draws once under the row; a failure keeps its count in the error tone, and beside other notices each kind
// counts there too. Narrow, the notices are counted as one (`3 notices`) before a call count gives way, a failure
// never. A click opens the row: the calls, then each notice's own row with what it answered.
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { play } from "../../sim-tui/stop-notices.ts"

const FILE = "cmd/prime/prime-stop-notices-low-120.sim.test.tsx"
/** Seeds this file runs: a seed plays every case. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 120, height: 50 }

App.bootTest(BOOT)

/** Each case's line to wait on and click. */
const LINES = { finished: "1 shell finished", failed: "1 shell failed", beside: "1 agent finished", inRow: "1 call ended" }

seeded("a stop notice counts in the turn's activity row across its end; a failure keeps its tone; a click opens it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* play(BOOT, "prime-stop-notices-low-120", seed, LINES)
    expect(frames).toEqual(EXPECTED)
  }),
)

/** Each case's transcript, folded and clicked open. */
const EXPECTED = {
  "finished": {
    "folded": [
      " ┃ Run the turn script.",
      "",
      "  + 1 command, 1 thought, 1 shell finished",
      "                                                                                                10:00 AM ET · 15:00 UTC"
    ],
    "opened": [
      " ┃ Run the turn script.",
      "",
      "  − 1 command, 1 thought, 1 shell finished",
      "  ∴ Start the script.",
      "  ● Ran sh /tmp/turn-a.sh 2>&1",
      "    │ started",
      "",
      "  ● Shell finished · sh /tmp/turn-a.sh 2>&1",
      "  └ 1 failure vitrine-storm-tests (LATEST, 1, 7)",
      "    {",
      "      \"message\": \"Server Error\"",
      "    }",
      "    line 5",
      "    … +2 lines (ctrl+o)",
      "                                                                                                10:00 AM ET · 15:00 UTC"
    ]
  },
  "failed": {
    "folded": [
      " ┃ Run the turn script again.",
      "",
      "  + 1 command, 1 thought, 1 shell failed",
      "                                                                                                10:00 AM ET · 15:00 UTC"
    ],
    "opened": [
      " ┃ Run the turn script again.",
      "",
      "  − 1 command, 1 thought, 1 shell failed",
      "  ∴ Start the script.",
      "  ● Ran sh /tmp/turn-a.sh 2>&1",
      "    │ started",
      "",
      "  ✗ Shell failed · sh /tmp/turn-a.sh 2>&1",
      "  └ 1 failure vitrine-storm-tests (LATEST, 1, 7)",
      "    {",
      "      \"message\": \"Server Error\"",
      "    }",
      "    line 5",
      "    … +2 lines (ctrl+o)",
      "                                                                                                10:00 AM ET · 15:00 UTC"
    ]
  },
  "beside": {
    "folded": [
      " ┃ Run it once more.",
      "",
      "  + 1 command, 1 thought, 1 call ended, 1 shell finished, 1 agent finished",
      "                                                                                                10:00 AM ET · 15:00 UTC"
    ],
    "opened": [
      " ┃ Run it once more.",
      "",
      "  − 1 command, 1 thought, 1 call ended, 1 shell finished, 1 agent finished",
      "  ∴ Start the script.",
      "  ● Ran sh /tmp/turn-a.sh 2>&1",
      "    │ started",
      "",
      "  ◈ 1 background call ended",
      "  ● Shell finished · sh /tmp/turn-a.sh 2>&1",
      "  └ 1 failure vitrine-storm-tests (LATEST, 1, 7)",
      "    {",
      "      \"message\": \"Server Error\"",
      "    }",
      "    line 5",
      "    … +2 lines (ctrl+o)",
      "",
      "  ● Implementor finished · Fix the parser",
      "                                                                                                10:00 AM ET · 15:00 UTC"
    ]
  },
  "inRow": {
    "folded": [
      " ┃ Run it, then go on.",
      "",
      "  + 1 command, 1 thought, 1 shell finished, 1 call ended"
    ],
    "opened": [
      " ┃ Run it, then go on.",
      "",
      "  − 1 command, 1 thought, 1 shell finished, 1 call ended",
      "  ∴ Start the script.",
      "  ● Ran 1 command · 1 shell finished",
      "  ├ Ran sh /tmp/turn-a.sh 2>&1",
      "  │ │ started",
      "  └ Shell finished · sh /tmp/turn-a.sh 2>&1",
      "    1 failure vitrine-storm-tests (LATEST, 1, 7)",
      "    {",
      "      \"message\": \"Server Error\"",
      "    }",
      "    line 5",
      "    … +2 lines (ctrl+o)",
      "",
      "  ◈ 1 background call ended"
    ]
  }
}

App.closeTest()
