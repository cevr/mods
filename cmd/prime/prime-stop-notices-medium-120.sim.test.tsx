// @reads all
// @reads-reason native TUI plugin loader reads at sim-tui/app.ts: createAppFixture({
// A background shell's stop notice after a turn that ran a command and thought, at verbosity medium, on the
// simulated TUI (sim-tui/) at 120 columns, the owner's recording's shape among them (sim-tui/stop-notices.ts): a
// notice with no call group or activity row to join draws no row and no output of its own; it is a member of the
// notice fold (mods/prime/notices.ts), `● 1 shell finished`, a failure `✗ 1 shell failed` in the error tone, and
// beside other notices one more kind of their run. A click opens its own group with what it answered.
import { Effect } from "effect"
import * as App from "../../sim-tui/app.ts"
import { play } from "../../sim-tui/stop-notices.ts"

const FILE = "cmd/prime/prime-stop-notices-medium-120.sim.test.tsx"
/** Seeds this file runs: a seed plays every case. */
const SEEDS = 2
const { seeded } = App.runner(FILE, SEEDS)
const BOOT: App.BootOptions = { file: FILE, plugins: ["cmd/prime"], width: 120, height: 50, config: { session: { verbosity: "medium" } } }

App.bootTest(BOOT)

/** Each case's line to wait on and click. */
const LINES = { finished: "1 shell finished", failed: "1 shell failed", beside: "3 notices", inRow: "1 call ended" }

seeded("a stop notice with nothing to join folds into the notice line; a failure keeps its tone; a click opens it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const frames = yield* play(BOOT, "prime-stop-notices-medium-120", seed, LINES)
    expect(frames).toEqual(EXPECTED)
  }),
)

/** Each case's transcript, folded and clicked open. */
const EXPECTED = {
  "finished": {
    "folded": [
      " ┃ Run the turn script.",
      "",
      "  ∴ Start the script.",
      "  ● Ran sh /tmp/turn-a.sh 2>&1",
      "    │ started",
      "                                                                                                10:00 AM ET · 15:00 UTC",
      "",
      "  ● 1 shell finished"
    ],
    "opened": [
      " ┃ Run the turn script.",
      "",
      "  ∴ Start the script.",
      "  ● Ran sh /tmp/turn-a.sh 2>&1",
      "    │ started",
      "                                                                                                10:00 AM ET · 15:00 UTC",
      "",
      "  ● 1 shell finished",
      "    ● Shell finished · sh /tmp/turn-a.sh 2>&1",
      "    └ 1 failure vitrine-storm-tests (LATEST, 1, 7)",
      "      {",
      "        \"message\": \"Server Error\"",
      "      }",
      "      line 5",
      "      … +2 lines (ctrl+o)"
    ]
  },
  "failed": {
    "folded": [
      " ┃ Run the turn script again.",
      "",
      "  ∴ Start the script.",
      "  ● Ran sh /tmp/turn-a.sh 2>&1",
      "    │ started",
      "                                                                                                10:00 AM ET · 15:00 UTC",
      "",
      "  ✗ 1 shell failed"
    ],
    "opened": [
      " ┃ Run the turn script again.",
      "",
      "  ∴ Start the script.",
      "  ● Ran sh /tmp/turn-a.sh 2>&1",
      "    │ started",
      "                                                                                                10:00 AM ET · 15:00 UTC",
      "",
      "  ✗ 1 shell failed",
      "    ✗ Shell failed · sh /tmp/turn-a.sh 2>&1",
      "    └ 1 failure vitrine-storm-tests (LATEST, 1, 7)",
      "      {",
      "        \"message\": \"Server Error\"",
      "      }",
      "      line 5",
      "      … +2 lines (ctrl+o)"
    ]
  },
  "beside": {
    "folded": [
      " ┃ Run it once more.",
      "",
      "  ∴ Start the script.",
      "  ● Ran sh /tmp/turn-a.sh 2>&1",
      "    │ started",
      "                                                                                                10:00 AM ET · 15:00 UTC",
      "",
      "  ◈ 3 notices"
    ],
    "opened": [
      " ┃ Run it once more.",
      "",
      "  ∴ Start the script.",
      "  ● Ran sh /tmp/turn-a.sh 2>&1",
      "    │ started",
      "                                                                                                10:00 AM ET · 15:00 UTC",
      "",
      "  ◈ 3 notices",
      "    ◈ 1 background call ended",
      "    ● Shell finished · sh /tmp/turn-a.sh 2>&1",
      "    └ 1 failure vitrine-storm-tests (LATEST, 1, 7)",
      "      {",
      "        \"message\": \"Server Error\"",
      "      }",
      "      line 5",
      "      … +2 lines (ctrl+o)",
      "",
      "    ● Implementor finished · Fix the parser"
    ]
  },
  "inRow": {
    "folded": [
      " ┃ Run it, then go on.",
      "",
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
      "  ◈ 1 call ended"
    ],
    "opened": [
      " ┃ Run it, then go on.",
      "",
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
      "  ◈ 1 call ended",
      "    ◈ 1 background call ended"
    ]
  }
}

App.closeTest()
