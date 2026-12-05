// The setup pool-openai-send-hold.sim.test.ts and pool-openai-send-hold-accounts.sim.test.ts share, split so each file keeps its CPU budget.
import { Schema } from "effect"
import { Pace } from "@dotfiles/opencode-pool/pace"

export const decode = Schema.decodeUnknownSync(Pace)
export const DIRECTORY = "/scratch/openai"
export const POOL = "dotfiles-opencode.pool"
