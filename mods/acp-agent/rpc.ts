// The acp-agent plugin's RPC, for the pool's report and its /pool panel:
// - `lines` answers the agy logins' rows and the counted tokens' line
//   (logins.ts `reportLines`, usage.ts `reportLine`) as `{ lines }`;
// - `accounts` answers the logins as the pool's status accounts
//   (logins.ts `accountsOf`) as `{ accounts }`;
// - `turns` answers every turn counted, each with the login it ran on when
//   known (usage.ts `Turn`), as `{ turns }`: the pool keeps them as agy
//   spends (mods/pool/antigravity/spends.ts);
// - `release` (`{ sessionID }`) ends the agy a child session keeps between
//   turns, when that child is stopped: the host gives a plugin no signal for a
//   stop of an idle session, so the kernel's stop (mods/kernel
//   opencode/subagents.ts) calls it;
// - `admission` answers what a new agy start would get now (model.ts `quote`: the start's own decision, asked and
//   not taken) and the logins' labels, as `{ quote, labels }`: the pool's `pool_available` says it, labels left out.
// None waits on a read of agy.
import { Schema } from "effect"
import { Quote } from "./admission.ts"
import { Turn } from "./usage.ts"

export const ACP_AGENT = {
  id: "dotfiles-opencode.acp-agent",
  methods: {
    lines: { input: { type: "object" }, output: { type: "object" } },
    accounts: { input: { type: "object" }, output: { type: "object" } },
    turns: { input: { type: "object" }, output: { type: "object" } },
    release: { input: { type: "object", properties: { sessionID: { type: "string" } }, required: ["sessionID"] }, output: { type: "object" } },
    admission: { input: { type: "object" }, output: { type: "object" } },
  },
  events: {},
} as const

/** The `release` input: the child session stopped. */
export const Release = Schema.Struct({ sessionID: Schema.String })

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

/** The `admission` answer: what a new start would get now, and the logins' labels (to keep out of what is said). */
export const AdmissionAnswer = Schema.Struct({ quote: Quote, labels: Schema.Array(Schema.String) })
export type AdmissionAnswer = typeof AdmissionAnswer.Type

/** The `turns` answer. */
export const Turns = Schema.Struct({ turns: Schema.Array(Turn) })
export type Turns = typeof Turns.Type
