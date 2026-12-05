// The setup pool-usage-windows.sim.test.ts and pool-usage-windows-mixed.sim.test.ts share, split so each file keeps its CPU budget.
import { ULTRA, type UsageLayout } from "./pool-reset-backed-pace.fixture.ts"

export const WEEK_ONLY = ULTRA
export const FULL: UsageLayout = { five_hour: "window", seven_day: "window", extra: false }
