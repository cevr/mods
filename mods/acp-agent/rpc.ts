// The acp-agent plugin's RPC: `lines` answers agy's usage as counted
// (usage.ts `reportLine`), `{ lines }`, for the pool's report and /pool panel
// to show beside Antigravity's quota rows.
import { Schema } from "effect"

export const ACP_AGENT = {
  id: "dotfiles-opencode.acp-agent",
  methods: {
    lines: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {},
} as const

/** The `lines` answer. */
export const Lines = Schema.Struct({ lines: Schema.Array(Schema.String) })
export type Lines = typeof Lines.Type
