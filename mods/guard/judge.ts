// The guard's `judge` RPC, for a tool call the host's hooks do not see: an
// agy worker's cell runs its tools outside a model's turn
// (@dotfiles/opencode-acp-agent/opencode/cells), so it asks here before each
// one, and the guard judges it exactly as its `execute.before` hook judges a
// model's call. The answer names why it is refused, or nothing.
import { Schema } from "effect"

/** What is asked: the session the call runs in, the tool and its input. */
export const Judge = Schema.Struct({ sessionID: Schema.String, tool: Schema.String, input: Schema.Unknown })
export type Judge = typeof Judge.Type

/** The answer: `refused` with the guard's words, or no field when the call may run. */
export const Judged = Schema.Struct({ refused: Schema.optionalKey(Schema.String) })
export type Judged = typeof Judged.Type

export const GUARD = {
  id: "dotfiles-opencode.guard",
  methods: {
    judge: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {},
} as const
