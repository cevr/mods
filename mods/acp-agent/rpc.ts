// The acp-agent plugin's RPC, for the pool's report and its /pool panel:
// - `lines` answers the agy logins' rows and the counted tokens' line
//   (logins.ts `reportLines`, usage.ts `reportLine`) as `{ lines }`;
// - `accounts` answers the logins as the pool's status accounts
//   (logins.ts `accountsOf`) as `{ accounts }`.
// Neither waits on a read of agy.
import { Schema } from "effect"

export const ACP_AGENT = {
  id: "dotfiles-opencode.acp-agent",
  methods: {
    lines: { input: { type: "object" }, output: { type: "object" } },
    accounts: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {},
} as const

/** The `lines` answer. */
export const Lines = Schema.Struct({ lines: Schema.Array(Schema.String) })
export type Lines = typeof Lines.Type

/** One login as the `accounts` answer carries it: the pool's AccountStatus fields the panel draws. */
export const AgyAccount = Schema.Struct({
  credentialID: Schema.String,
  hold: Schema.optionalKey(Schema.Struct({ kind: Schema.Literals(["signin", "usage-limit"]), until: Schema.Finite, at: Schema.Finite })),
  reading: Schema.optionalKey(
    Schema.Struct({
      at: Schema.Finite,
      windows: Schema.Array(Schema.Struct({ name: Schema.String, utilization: Schema.Finite, resetAt: Schema.optionalKey(Schema.Finite) })),
    }),
  ),
  load: Schema.Finite,
  live: Schema.Finite,
  noRoom: Schema.Boolean,
})
export type AgyAccount = typeof AgyAccount.Type

/** The `accounts` answer. */
export const Accounts = Schema.Struct({ accounts: Schema.Array(AgyAccount) })
export type Accounts = typeof Accounts.Type
