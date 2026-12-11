// @reads all
// @reads-reason computed read at mods/kernel/filestore/files.ts: const info = yield* Effect.tryPromise({ try: () => stat(path), catch: unreadable })
// A subagent's question to its orchestrator, asked from a kernel cell, that nobody answers within the cell's wait
// (the kernel's cut, mods/kernel/waiting.ts WAIT_MS, on the world's clock), on the simulated host: the cut keeps the
// call as a handle and the asker's turn ends, yet the asker stays blocked. Its parent gets no report while the
// question is open; the answer, when it comes, is the asker's next input, and its reply after it is its one report.
// The same holds across a restart in the middle of the wait.
//
// The path is the real server's: the root's `subagent` call starts the worker, whose `kernel` call runs a cell that
// calls `ask_orchestrator` through the kernel's tool bridge to the orchestrate and questions plugins; a cut keeps it
// in the wakes plugin's handle registry. Only the worker process is stood in: its cell makes the one call and is cut
// at the wait, as the real worker's cut does (mods/kernel/worker/workers.ts, its own tests).
import { Effect } from "effect"
import { ASK_ORCHESTRATOR_TOOL } from "@dotfiles/opencode-questions/kept"
import { ASK_ORCHESTRATOR } from "@dotfiles/opencode-orchestrate/asking"
import { WAIT_MS } from "@dotfiles/opencode-kernel/waiting"
import { boot, REAL, WAITING } from "./ask-world.fixture.ts"
import { simulationRunner } from "../../sim/seed.ts"

const { seeded } = simulationRunner("cmd/orchestrate/ask-outlasts-cut.sim.test.ts")

seeded("A1a, A1b: an ask that outlasts the cell's wait keeps its question open and reports nothing; the reply after the answer is the one report", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, worker, reports, held, answer } = yield* boot(seed)
    expect(worker).not.toBe("")
    // Past the cut (2 minutes) and long after: the question is open, and the parent has no report of the worker.
    yield* world.advance(WAIT_MS + 10 * 60_000)
    expect(world.context(worker).some((message) => message.type === "tool" && message.output.includes("still running"))).toBe(true)
    expect(yield* held()).toEqual(["q1"])
    expect(reports()).toEqual([])
    expect((yield* answer).error).toBeFalsy()
    yield* world.advance(60_000)
    // One report, the real one: the worker's reply after its answer.
    expect(reports().length).toBe(1)
    expect(reports()[0]).toContain(REAL)
    expect(reports()[0]).not.toContain(WAITING)
  }),
)

seeded("A1c: a restart in the middle of the wait: still no report while the question is open, then the one real report", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { world, reports, held, answer } = yield* boot(seed)
    yield* world.advance(WAIT_MS + 60_000)
    yield* world.down
    yield* world.up
    yield* world.advance(10 * 60_000)
    expect(yield* held()).toEqual(["q1"])
    expect(reports()).toEqual([])
    expect((yield* answer).error).toBeFalsy()
    yield* world.advance(60_000)
    expect(reports().length).toBe(1)
    expect(reports()[0]).toContain(REAL)
    expect(reports()[0]).not.toContain(WAITING)
  }),
)

seeded("the hold reads the kept calls of the tool the orchestrate plugin names", ({ expect }) =>
  Effect.sync(() => {
    expect(ASK_ORCHESTRATOR_TOOL).toBe(ASK_ORCHESTRATOR)
  }),
)
