// The setup pool-openai-send-hold.sim.test.ts, pool-openai-send-hold-accounts.sim.test.ts, pool-openai-send-hold-retries.sim.test.ts share, split so each file keeps its CPU budget.
import { Schema } from "effect"
import { Pace } from "@dotfiles/opencode-pool/pace"
import { HeldSendAnswer } from "@dotfiles/opencode-pool/refuse"

export const decode = Schema.decodeUnknownSync(Pace)
export const DIRECTORY = "/scratch/openai"
export const POOL = "dotfiles-opencode.pool"
export const heldSendOf = Schema.decodeUnknownSync(HeldSendAnswer)
