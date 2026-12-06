// The setup pool-usage-read-failure.sim.test.ts and pool-usage-read-failure-limits.sim.test.ts share, split so each file keeps its CPU budget.
import { type UsageLayout } from "./pool-reset-backed-pace.fixture.ts"

export const MINUTE = 60_000
export const FULL: UsageLayout = { five_hour: "window", seven_day: "window", extra: false }
export const BOTH_UNRECOGNISED: UsageLayout = { five_hour: "unrecognised", seven_day: "unrecognised", extra: false }
