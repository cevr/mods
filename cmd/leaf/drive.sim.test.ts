// The delivery oracle's driver keeps the surface it reports whole: a focus is a
// real turn in the focused session and moves no verdict; a letter for a review
// no request was acknowledged for, or one whose outcome is neither a verdict nor
// a close (unavailable, expired), fails the run instead of being dropped or read
// as a close. And the pre-acknowledgment fault: an inbox that admitted a letter
// whose delivered mark was never written gets the same letter again after a
// restart, and shows it once.
import { Cause, Effect, Exit } from "effect"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { launcherEnds, leafWrites, letters, machine, play, plugin, resultJson, reviewIdOf, script, surfaceOf, SYNC_MS, WORK } from "./drive.ts"
import { PLAN } from "./server.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/drive.sim.test.ts")

const setUp = (seed: number) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK })
    const sessions = { A: yield* world.session(WORK, { title: "A" }), B: yield* world.session(WORK, { title: "B" }) }
    const submit = (session: string) => world.tool(session, PLAN, { path: "notes.md" }).pipe(Effect.flatMap((answer) => Effect.fromOption(reviewIdOf(answer.output))))
    return { m, world, leaf, sessions, submit }
  })

const offSurface = (exit: Exit.Exit<unknown, unknown>) => Exit.isFailure(exit) && Cause.hasDies(exit.cause)

seeded("a focus is a turn in the focused session, and the verdict still reaches only the asking one", ({ seed, expect }) =>
  Effect.gen(function* () {
    const seen = yield* play(
      [{ type: "submit", request: 0, session: "A" }, { type: "focus", session: "B" }, { type: "leaf", request: 0, verdict: "approve" }, { type: "focus", session: "A" }, { type: "sync" }, { type: "sync" }],
      seed,
    )
    expect(seen).toEqual({ receipts: [0], deliveries: [{ request: 0, session: "A", verdict: "approve" }] })
  }),
)

seeded("a letter for no acknowledged request, or an unavailable one, fails the surface", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, sessions, submit } = yield* setUp(seed)
    const known = yield* submit(sessions.A)
    const stray = yield* submit(sessions.A)
    yield* leafWrites(m, known, resultJson("closed"))
    yield* world.advance(SYNC_MS)
    expect(yield* surfaceOf(world, sessions, new Map([[0, known]]))).toEqual({ receipts: [0], deliveries: [{ request: 0, session: "A", verdict: "closed" }] })
    yield* leafWrites(m, stray, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    expect(offSurface(yield* Effect.exit(surfaceOf(world, sessions, new Map([[0, known]]))))).toBe(true)
    const ended = yield* submit(sessions.B)
    yield* launcherEnds(m, ended, 1, world.now())
    yield* world.advance(SYNC_MS)
    expect(offSurface(yield* Effect.exit(surfaceOf(world, sessions, new Map([[0, known], [1, ended]]))))).toBe(true)
  }),
)

seeded("a letter admitted before its delivered mark was written comes again after a restart, and shows once", ({ seed, expect }) =>
  Effect.gen(function* () {
    const { m, world, leaf, sessions, submit } = yield* setUp(seed)
    const id = yield* submit(sessions.A)
    // The settle write goes through; the delivered mark after the inbox admitted the letter dies.
    world.faults.failWrites(leaf.id, 1, 1)
    yield* leafWrites(m, id, resultJson("request_changes"))
    yield* world.advance(SYNC_MS)
    yield* world.restart
    yield* world.advance(SYNC_MS)
    yield* world.advance(SYNC_MS)
    expect(letters(world, sessions.A).map((letter) => letter.metadata["reviewId"])).toEqual([id])
    expect(letters(world, sessions.B)).toEqual([])
  }),
)
