// The forced-start law's NEVER list: an orchestrator's force passes the pool's spend-evenly lines, the month's and the
// week's, and nothing else (pool-law-forced.fixture.ts: OpenCode Go's two keys past their month lines). Each of the
// other holds is driven in turn and holds a forced start and a forced run's request: the 5-hour hold line, a limit the
// provider reports, a spent month, a meter that cannot be read (no evidence to go out on), a key that needs signing in,
// the launch agreement, and a provider's refusal with its retry-after.
import { Effect } from "effect"
import * as Go from "../../sim/go.ts"
import { simulationRunner } from "../../sim/seed.ts"
import * as World from "../../sim/world.ts"
import { goWorld, verdict, HOUR, KEYS, MINUTE, MODEL, MONTH_RESET, pastMonth } from "./pool-law-forced.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-law-forced-holds.sim.test.ts")

/** Past the meter's freshness (a reading under 10 minutes old serves), so the next pace reads the meters again. */
const STALE = 11 * MINUTE

seeded("a forced start and a forced run's request are held by the 5-hour line, a provider's limit, the launch agreement, an unread meter and a sign-in", ({ seed, expect }) =>
  Effect.gen(function* () {
    const go = yield* goWorld(seed)
    /** The forced start's pace, and how a new forced child's turn went. */
    const forcedNow = () => Effect.gen(function* () {
      yield* go.world.advance(STALE)
      const pace = yield* go.startPace("forced")
      const child = yield* go.child()
      yield* go.forceRun(child)
      return { pace, turn: yield* go.turn(child) }
    })
    // Usable but for the month line: the force passes it.
    expect(yield* forcedNow()).toMatchObject({ pace: { ok: true }, turn: "ran" })
    // The 5-hour hold line holds.
    pastMonth(go.backend, Go.meter(97, World.START + 3 * HOUR))
    const short = yield* forcedNow()
    expect([verdict(short.pace).ok, verdict(short.pace).reasonCode, short.turn]).toEqual([false, "quota-limit", "held"])
    expect(short.pace.reason).toContain("its 5-hour window at")
    // A limit the provider reports holds.
    pastMonth(go.backend, { status: "rate-limited", percent: 100, resetsAt: go.world.now() + 30 * MINUTE })
    const limited = yield* forcedNow()
    expect([limited.pace.ok, limited.turn]).toEqual([false, "held"])
    // Usable again: the force passes the month line again.
    yield* go.world.advance(30 * MINUTE)
    pastMonth(go.backend)
    expect(yield* forcedNow()).toMatchObject({ pace: { ok: true }, turn: "ran" })
    // The launch agreement holds: a launch identity used for another launch is never agreed, forced or not.
    expect((yield* go.launch("forced", "forced-law-again")).ok).toBe(true)
    const reused = yield* go.launch("forced", "forced-law-again", `${MODEL.id}-other`)
    expect([reused.ok, reused.reason]).toEqual([false, "the launch identity is already used or its reservation expired; decide the launch again"])
    // A meter that cannot be read leaves no evidence to go out on: held.
    go.backend.meter.mode = "500"
    const unread = yield* forcedNow()
    expect([unread.pace.ok, unread.turn]).toEqual([false, "held"])
    go.backend.meter.mode = "ok"
    // A key the provider no longer knows needs signing in: held.
    go.backend.accounts.delete(KEYS.a)
    go.backend.accounts.delete(KEYS.b)
    const signIn = yield* forcedNow()
    expect([signIn.pace.ok, signIn.turn]).toEqual([false, "held"])
  }))

seeded("a provider's refusal and a spent month hold a forced start and a forced run's request", ({ seed, expect }) =>
  Effect.gen(function* () {
    const go = yield* goWorld(seed)
    // The provider refuses with a retry-after: the logins it refused on hold, forced or not.
    go.refusing.on = true
    const refused = yield* go.child()
    yield* go.forceRun(refused)
    expect(yield* go.turn(refused)).not.toBe("ran")
    go.refusing.on = false
    const held = yield* go.startPace("forced")
    expect(held.ok).toBe(false)
    const after = yield* go.child()
    yield* go.forceRun(after)
    expect(yield* go.turn(after)).toBe("held")
    // Past the retry-after, a spent month (100%) holds: nothing runs on it until its reset.
    yield* go.world.advance(HOUR + MINUTE)
    go.backend.accounts.set(KEYS.a, { rolling: Go.meter(5, go.world.now() + 4 * HOUR), weekly: Go.meter(5, go.world.now() + 4 * HOUR), monthly: Go.meter(100, MONTH_RESET) })
    go.backend.accounts.set(KEYS.b, { rolling: Go.meter(5, go.world.now() + 4 * HOUR), weekly: Go.meter(5, go.world.now() + 4 * HOUR), monthly: Go.meter(100, MONTH_RESET) })
    yield* go.world.advance(11 * MINUTE)
    const spent = yield* go.startPace("forced")
    expect(spent.ok).toBe(false)
    const child = yield* go.child()
    yield* go.forceRun(child)
    expect(yield* go.turn(child)).toBe("held")
  }))
