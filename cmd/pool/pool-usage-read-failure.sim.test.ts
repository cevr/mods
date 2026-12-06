// @reads all
// @reads-reason subprocess reads at mods/pool/antigravity/live.ts: spawn(["/usr/bin/security", "find-generic-password", "-s", "gemini", "-a", "antigravity", "-w"], {
// A login the pool has already measured is never held merely because its usage
// reads keep failing (endpoint unavailable, or a 200 whose tracked fields do
// not read): after one bounded failed read it sends as unmeasured, its last
// REPORTED windows still bind until their own reset, a 429 still holds with a
// finite retry, and the next successful read restores measured state.
// Split with pool-usage-read-failure-limits.sim.test.ts so each file keeps its CPU budget (their shared setup: pool-usage-read-failure.fixture.ts).
import { Effect } from "effect"
import { simulationRunner } from "../../sim/seed.ts"
import { fixture, fleet, HOUR, quota, refunds, type UsageLayout } from "./pool-reset-backed-pace.fixture.ts"
import { MINUTE, FULL, BOTH_UNRECOGNISED } from "./pool-usage-read-failure.fixture.ts"

const { seeded } = simulationRunner("cmd/pool/pool-usage-read-failure.sim.test.ts")

const BOTH_MISSING: UsageLayout = { five_hour: "missing", seven_day: "missing", extra: false }

const E1_ROWS: ReadonlyArray<{ readonly label: string; readonly layout: UsageLayout; readonly unavailable: boolean }> = [
  { label: "control (unchanged)", layout: FULL, unavailable: false },
  { label: "endpoint unavailable", layout: FULL, unavailable: true },
  { label: "both tracked fields unrecognised", layout: BOTH_UNRECOGNISED, unavailable: false },
  { label: "both tracked fields missing", layout: BOTH_MISSING, unavailable: false },
]

for (const row of E1_ROWS) {
  seeded(`E1 (${row.label}): an idle measured Anthropic login sends within one bounded read and recovers measured state`, ({ expect }) =>
    Effect.gen(function* () {
      const made = fixture({ a: quota(0.2, 0.1) }, refunds)
      made.layouts.a = FULL
      const { world, session, pace, primary } = yield* fleet(made, { sweepMinutes: 10 })
      const id = yield* session("e1_idle")
      expect(yield* pace(id)).toMatchObject({ ok: true, measured: true, eligible: ["a"] })
      yield* world.prompt(id, "first prompt on measured windows")
      yield* world.until(() => primary().length === 1, HOUR)
      made.layouts.a = row.layout
      made.unavailable = row.unavailable
      yield* world.advance(40 * MINUTE)
      const afterIdle = yield* pace(id)
      const failing = row.unavailable || row.layout !== FULL
      expect(afterIdle).toMatchObject({ ok: true, measured: !failing, eligible: ["a"] })
      if (failing) expect(afterIdle.admission).toBeUndefined()
      yield* world.prompt(id, "second prompt after 40 min idle under failing reads")
      // Sends within one bounded read (never held for 2 h on usage-unread).
      const sent = yield* world.until(() => primary().length === 2, 25_000).pipe(
        Effect.as(true),
        Effect.orElseSucceed(() => false),
      )
      expect(sent).toBe(true)
      // Once the endpoint answers again, the next successful read restores measured state.
      made.layouts.a = FULL
      made.unavailable = false
      yield* world.advance(11 * MINUTE)
      expect(yield* pace(id)).toMatchObject({ ok: true, measured: true, admission: "ordinary", eligible: ["a"] })
    }),
  )
}
