// The setup pool-hold-wake.sim.test.ts and pool-hold-wake-roots.sim.test.ts share, split so each file keeps its CPU budget.

export const MINUTE = 60_000
export const WORK = "/scratch/wake"
export const POOL = "dotfiles-opencode.pool"
export const HOLD_ROW = "anthropic/hold/cred_first"
export const ANSWER = "woken child answered"

export const RESTARTS = ["none", "reload", "down-up"] as const
