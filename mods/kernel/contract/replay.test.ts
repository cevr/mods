// @reads all
// @reads-reason computed read at mods/kernel/contract/driver.ts: for await (const chunk of Bun.file(responses).stream())
// Replay at the worker boundary, recorded as a fact (WORKER-CONTRACT.md,
// "Events", replayable): a fixed session's host frames, fed to a fresh worker,
// give the same worker frames and stdout, or differ only at the paths named
// in the engine's record below. A new difference, or one that went away, fails
// the test: either is news about the worker's determinism.
import { expect, test } from "bun:test"
import { commandFromEnv } from "./engines.ts"
import { isType, runCell, start, type Call } from "./driver.ts"
import { inScratch, withWorker } from "./obligations.ts"
import { differences, hostSide, replay, workerSide } from "./replay.ts"

/** Per engine: the paths where a replay is known to differ from its recording. */
const EXPECTED: Readonly<Record<string, ReadonlyArray<string>>> = {
  bun: [],
}

const command = commandFromEnv()

test(`a fresh ${command.engine} worker fed a recorded host side answers as recorded`, () =>
  inScratch(command, async (context) => {
    const recorded = await withWorker(context, async (worker) => {
      const echo = (call: Call) => ({ ok: true as const, value: call.input })
      await runCell(worker, context.cells.bind.source, { id: "r1", token: "tr1" })
      await runCell(worker, context.cells.callTool.source, { id: "r2", token: "tr2", tools: [context.cells.callTool.tool], answer: echo })
      await runCell(worker, context.cells.printAndValue.source, { id: "r3", token: "tr3" })
      await runCell(worker, context.cells.rawStdout.source, { id: "r4", token: "tr4" })
      worker.send({ type: "snapshot", id: "r5" })
      await worker.take(isType("snapshot", "r5"))
      await worker.marker("tr4")
      return { sent: hostSide(worker), said: workerSide(worker) }
    })
    const fresh = start(context.command, context.directory)
    try {
      const said = await replay(fresh, recorded.sent, recorded.said)
      const found = differences(recorded.said, said)
      console.log(`replay of ${recorded.sent.length} host frames: ${found.length === 0 ? "the worker side matched" : `differs at ${found.join(", ")}`}`)
      expect(found).toEqual([...(EXPECTED[context.command.engine] ?? [])])
    } finally {
      fresh.kill()
      await fresh.exited
    }
  }), 30_000)
