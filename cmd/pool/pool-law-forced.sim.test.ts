// The forced-start law (owner, 2026-12-16: "allowing like a force option or something when starting subagents through a
// pool, and then the orchestrator can be the one that decides whether to hold the line or not"), on OpenCode Go's two
// keys past their month lines (pool-law-forced.fixture.ts). An unforced start is held as it always was, at the same
// opening; a forced one (the pool's `pace` and `reserveLaunch` asked with `force`, which orchestrate sends only for an
// orchestrator's start) runs, and so do its child's requests once the run is forced (`forceRun`), until the run ends;
// a restart keeps it, and no other session or pool gets it. The pool's status counts the day's forced starts and
// tokens, with each account's projected run-out.
import { Effect, Schema } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { FORCED_MONTH, goWorld, OPENS_AT, verdict } from "./pool-law-forced.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced.sim.test.ts")
const decodePush = Schema.decodeUnknownSync(Schema.Struct({ ok: Schema.Boolean, text: Schema.String }))

seeded("past the month line an unforced start is held as before; a forced one runs, its run's requests run, and status counts it", ({ seed, expect }) =>
  Effect.gen(function* () {
    const go = yield* goWorld(seed)
    // Unforced: held on the month line, opening when the build before force opened it.
    const unforced = yield* go.startPace()
    expect(verdict(unforced)).toEqual({ ok: false, retryAt: OPENS_AT, reasonCode: "quota-limit" })
    expect(unforced.reason).toContain("its month past its spend-evenly line")
    expect(unforced.reason).not.toContain(FORCED_MONTH)
    expect(verdict(yield* go.launch("unforced"))).toEqual({ ok: false, retryAt: OPENS_AT, reasonCode: "quota-limit" })
    // Forced: the start runs, its words say so, and its launch is agreed.
    const forced = yield* go.startPace("forced")
    expect(forced.ok).toBe(true)
    expect(forced.reason).toContain(`${FORCED_MONTH} (2 accounts are past it`)
    expect((yield* go.launch("forced")).ok).toBe(true)
    // Its child's run is forced: its requests run. A sibling with no force is held, as before.
    const child = yield* go.child()
    expect(yield* go.forceRun(child)).toEqual({ pool: "opencode-go" })
    expect(yield* go.turn(child)).toBe("ran")
    const sibling = yield* go.child()
    expect(yield* go.turn(sibling)).toBe("held")
    // Status counts the day's forced starts and tokens on the pool, with each account's projected run-out.
    const status = yield* go.status()
    expect(status.text).toMatch(/Forced on opencode-go on \d{4}-\d{2}-\d{2} \(UTC\): 1 start and [1-9]\d* tokens of runs forced past its spend-evenly lines \(the month's and the week's\) by their orchestrators\./u)
    expect(status.text).toMatch(/A forced start on opencode-go passes its month spend-evenly line: [^\n]*account 1: 1mo 46%[^;]* it runs out ~/u)
  }))

seeded("the force ends with its run, survives a restart, and reaches no other session or pool", ({ seed, expect }) =>
  Effect.gen(function* () {
    const go = yield* goWorld(seed)
    const child = yield* go.child()
    yield* go.forceRun(child)
    // A restart keeps the forced run: its requests still pass the month's even line.
    yield* go.world.restart
    expect(yield* go.turn(child)).toBe("ran")
    // Its run ended (the turn went idle): the next round, not forced again, is held as any other.
    expect(yield* go.turn(child)).toBe("held")
    // Forced again, it runs again.
    yield* go.forceRun(child)
    expect(yield* go.turn(child)).toBe("ran")
    // The parent's own start is never forced by its child's run, nor a session of another pool: no pool paces it.
    expect(verdict(yield* go.startPace())).toEqual({ ok: false, retryAt: OPENS_AT, reasonCode: "quota-limit" })
    expect(yield* go.forceRun(yield* go.child(), "unpaced-provider")).toEqual({})
  }))

seeded("a push no longer lifts the month line: a month named on a push changes nothing, and the month holds as before", ({ seed, expect }) =>
  Effect.gen(function* () {
    const go = yield* goWorld(seed)
    // An older caller's month field is no field of the push any more: the push starts as one without it.
    const started = decodePush(yield* go.world.rpc("dotfiles-opencode.pool", "push", { action: "start", goal: "go work", hours: 1, month: ["opencode-go"] }))
    expect(started.ok).toBe(true)
    expect(started.text).not.toContain("month's spend-evenly line on opencode-go is lifted")
    expect(verdict(yield* go.startPace())).toEqual({ ok: false, retryAt: OPENS_AT, reasonCode: "quota-limit" })
    const child = yield* go.child()
    expect(yield* go.turn(child)).toBe("held")
  }))
