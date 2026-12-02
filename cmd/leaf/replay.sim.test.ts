// A tool call retried with its own ids (as a host replays a call after a
// restart), at each boundary of a submission: the identity counter's write,
// the review record's, the call record's, the series head's, the spool's (a
// full disk), and the record's acceptance. Each
// boundary fails once; then the same call comes again right away, after a
// restart, twice at once, or first while the fault is still there. Law: no
// answer acknowledges a review whose files are not staged; once the fault is
// gone the call is acknowledged, with one review; that review's verdict
// reaches its session once. A refusal the record holds is replayed as it was.
import { Effect } from "effect"
import * as Seed from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { leafWrites, letters, machine, plugin, resultJson, script, SYNC_MS, WORK } from "./drive.ts"
import { PLAN } from "./server.ts"

const { seeded } = Seed.simulationRunner("cmd/leaf/replay.sim.test.ts")

const BOUNDARIES = ["counter", "record", "call", "head", "spool", "accept"] as const
const RECOVERIES = ["retry", "restart", "concurrent", "still-failing"] as const
const CALL = { messageID: "msg_replay", callID: "call_replay" }

/** One history: the boundary fails, the call comes again by `recovery`; what each answer was and what was staged. */
const history = (seed: number, boundary: (typeof BOUNDARIES)[number], recovery: (typeof RECOVERIES)[number]) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    const leaf = plugin(m)
    yield* world.load(leaf, { directory: WORK })
    const session = yield* world.session(WORK, { title: "root" })
    const call = () => world.toolAgain(session, CALL, PLAN, { path: "notes.md" })
    // A first attempt's writes, in order: the identity counter (the review id, then the generation), the review's
    // record, the call's record naming it, the series head, the acceptance.
    const arm = () => {
      if (boundary === "counter") world.faults.failWrites(leaf.id, 1, 0)
      if (boundary === "record") world.faults.failWrites(leaf.id, 1, 2)
      if (boundary === "call") world.faults.failWrites(leaf.id, 1, 3)
      if (boundary === "head") world.faults.failWrites(leaf.id, 1, 4)
      if (boundary === "accept") world.faults.failWrites(leaf.id, 1, 5)
      m.stageFails = boundary === "spool"
    }
    const clear = () => {
      world.faults.failWrites(leaf.id, 0, 0)
      m.stageFails = false
    }
    const answers: Array<{ readonly error: boolean; readonly output: string; readonly staged: number }> = []
    const note = (answer: { readonly error: boolean; readonly output: string }) => answers.push({ error: answer.error, output: answer.output.split("\n")[0] ?? "", staged: m.reviews.size })

    arm()
    note(yield* call())
    if (recovery === "still-failing") {
      arm()
      note(yield* call())
    }
    clear()
    if (recovery === "restart") yield* world.restart
    if (recovery === "concurrent") for (const answer of yield* Effect.all([call(), call()], { concurrency: "unbounded" })) note(answer)
    else note(yield* call())
    // One more retry after everything: the same answer as the last.
    note(yield* call())

    const ids = [...m.reviews.keys()]
    for (const id of ids) yield* leafWrites(m, id, resultJson("approve"))
    yield* world.advance(SYNC_MS)
    yield* world.advance(SYNC_MS)
    return { boundary, recovery, answers, ids, letters: letters(world, session).map((letter) => letter.metadata["reviewId"]) }
  })

seeded("a call retried after a failure at each submission boundary: never a receipt without staged files, one review, one verdict", ({ seed, expect }) =>
  Effect.gen(function* () {
    for (const boundary of BOUNDARIES)
      for (const recovery of RECOVERIES) {
        const seen = yield* history(seed, boundary, recovery)
        // No acknowledgment before the files are staged.
        expect(seen.answers.filter((answer) => !answer.error && answer.staged === 0)).toEqual([])
        // The first attempt, at a failing boundary, is no acknowledgment.
        expect([boundary, recovery, seen.answers[0]?.error]).toEqual([boundary, recovery, true])
        // Once the fault is gone, the call is acknowledged, and every later attempt says the same.
        const last = seen.answers.at(-1)
        expect([boundary, recovery, last?.error]).toEqual([boundary, recovery, false])
        expect(seen.answers.at(-2)).toEqual(last)
        expect([boundary, recovery, seen.ids.length]).toEqual([boundary, recovery, 1])
        expect([boundary, recovery, seen.letters]).toEqual([boundary, recovery, seen.ids])
      }
  }),
)

seeded("a refusal the record holds is replayed: bytes changed between attempts of one call refuse it, and it stays refused", ({ seed, expect }) =>
  Effect.gen(function* () {
    const m = machine()
    m.files.set("notes.md", "# Plan\n")
    const world = World.make({ seed, script })
    yield* world.load(plugin(m), { directory: WORK })
    const session = yield* world.session(WORK, { title: "root" })
    const call = () => world.toolAgain(session, CALL, PLAN, { path: "notes.md" })
    m.stageFails = true
    const first = yield* call()
    m.stageFails = false
    m.files.set("notes.md", "# Plan, edited between attempts\n")
    const changed = yield* call()
    m.files.set("notes.md", "# Plan\n")
    yield* world.restart
    const again = yield* call()
    expect([first.error, changed.error, again.error]).toEqual([true, true, true])
    expect(changed.output).toContain("conflict")
    expect(again.output).toBe(changed.output)
    expect(m.reviews.size).toBe(0)
    yield* world.advance(SYNC_MS)
    expect(letters(world, session)).toEqual([])
  }),
)
