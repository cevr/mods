// @reads all
// @reads-reason computed read at mods/kernel/filestore/files.ts: const info = yield* Effect.tryPromise({ try: () => stat(path), catch: unreadable })
// The blocking ask's exits, on the simulated host (the world of ask-world.fixture.ts): a subagent blocked on its
// question to its orchestrator, archived, stops at once: its blocked call ends with a refusal it can read, no handle
// of it is left open, nothing of it runs on, and its parent is told once.
import { expect } from "bun:test"
import { Effect, Exit } from "effect"
import { WAIT_MS } from "@dotfiles/opencode-kernel/waiting"
import { ASK_AGAIN, boot, DIRECT_ASK } from "./ask-world.fixture.ts"
import { simulationRunner } from "../../sim/seed.ts"
import type * as World from "../../sim/world.ts"

const { seeded } = simulationRunner("cmd/orchestrate/ask-hold-exits.sim.test.ts")

/** How long after an archive the asker may still be running: the hold's read once a second, and the stop. */
const SOON = 5_000

const archivedStops = (seed: number, before: number) =>
  Effect.gen(function* () {
    const { world, worker, reports, handles, running } = yield* boot(seed)
    yield* world.advance(before)
    expect(running(worker)).toBe(true)
    yield* world.archive(worker)
    yield* world.advance(SOON)
    const asked = world.asked().filter((request) => request.sessionID === worker).length
    expect(running(worker)).toBe(false)
    yield* world.advance(10 * 60_000)
    // Nothing of it runs on: no request after it stopped, no handle of the ask left open, and its parent told once.
    expect(world.asked().filter((request) => request.sessionID === worker).length).toBe(asked)
    expect(running(worker)).toBe(false)
    expect((yield* handles).filter((handle) => handle.tool === "ask_orchestrator" && handle.state === "Open")).toEqual([])
    expect(reports().length).toBe(1)
  })


seeded("H1: a held asker archived after its cell's cut stops within seconds, its handle settled, its parent told once", ({ seed }) => archivedStops(seed, WAIT_MS + 60_000))

seeded("H1: an asker archived while its cell still waits on the ask stops within seconds, its parent told once", ({ seed }) => archivedStops(seed, 30_000))

seeded("H1: an ask put to an orchestrator already archived is released at once: the asker goes on, never held", ({ seed }) =>
  Effect.gen(function* () {
    const { world, root, worker, held, answer, running } = yield* boot(seed)
    yield* answer
    yield* world.advance(60_000)
    yield* world.archive(root)
    yield* world.prompt(worker, ASK_AGAIN)
    yield* world.advance(SOON)
    expect(yield* held()).toEqual([])
    expect(running(worker)).toBe(false)
    expect(world.context(worker).some((message) => message.type === "tool" && message.output.includes("released"))).toBe(true)
  }),
)

/**
 * The model's own kernel call of `sessionID` with a cell that asks nothing: whether it returned at once. The world runs
 * a tool call to its end without moving its clock, so a call a hold kept waiting fails (it waits on time).
 */
const plainCell = (world: World.World, sessionID: string) => Effect.map(Effect.exit(world.tool(sessionID, "kernel", { code: "noop" })), Exit.isSuccess)

seeded("an open owner question never holds a kernel call, before or after a blocking ask in the same process; a subagent, the only session that makes a blocking ask, cannot ask the owner", ({ seed }) =>
  Effect.gen(function* () {
    const { world, root, worker, answer } = yield* boot(seed)
    // The root, which never made a blocking ask, has an open owner question.
    expect((yield* world.tool(root, "ask_user_async", { questions: [{ question: "Owner, which region?", options: [{ label: "eu" }, { label: "us" }], assume: "eu" }] })).error).toBeFalsy()
    expect(yield* plainCell(world, root)).toBe(true)
    // A subagent, the only kind of session that makes a blocking ask, cannot ask the owner: no session holds both.
    expect((yield* world.tool(worker, "ask_user_async", { questions: [{ question: "Owner, which host?", options: [{ label: "a" }, { label: "b" }], assume: "a" }] })).error).toBe(true)
    // The worker's blocking ask, answered: the root's kernel call is still not held by its owner question.
    yield* answer
    yield* world.advance(60_000)
    expect(yield* plainCell(world, root)).toBe(true)
  }),
)

seeded("an ask in the asker's own call (not a cell), open and blocking: a kernel call of that session is not held by it", ({ seed }) =>
  Effect.gen(function* () {
    const { world, worker, held, running } = yield* boot(seed, `Pick the port. ${DIRECT_ASK}`)
    yield* world.advance(60_000)
    expect(yield* held()).toEqual(["q1"])
    expect(running(worker)).toBe(true)
    expect(yield* plainCell(world, worker)).toBe(true)
  }),
)
