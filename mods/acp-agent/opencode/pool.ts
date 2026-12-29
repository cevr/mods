// The pool's view of agy's quota, over its `antigravity` RPC
// (@dotfiles/opencode-pool/status): a quota limit a turn ended on is recorded
// there (the pool parses agy's reset from the text), a running worker holds a
// busy slot (`gate` with `recordStart`) until `release`, so the pool counts
// it across hosts, and a start asks the gate (no slot taken) for the logins'
// widths: how many agy starts the pool admits now. The pool's answers are best
// effort: a pool that is off or failing changes nothing here. The logins' weeks
// are paced on the pool's own even weekly line (`paceLayer`).
import type { Plugin } from "@opencode/plugin/effect"
import { Array as Arr, Effect, Layer, Option, Order, Schema } from "effect"
import type { RpcRequest } from "@dotfiles/opencode-pool/antigravity/wiring"
import { AccountStatus, POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { lineOf, weeklyPace } from "@dotfiles/opencode-pool/weekly-pace"
import type { PoolWidth } from "../admission.ts"
import type { Pace } from "../logins.ts"
import { EvenPace, PoolQuota } from "../service.ts"

/** The agent name the pool counts agy workers under (the pool's own key for them, not a tool). */
export const POOL_AGENT = "acp_agent"

/** The pool's even weekly line, as it paces an Anthropic login's week (working time, the Sabbath reserve), with nothing charged ahead. */
/** The weeks on or under the line, the one furthest under it (the most room on its own line) first. */
export const evenPace: Pace = (weeks, now) => {
  const paced = weeklyPace(weeks, now, 0)
  const room = new Map(weeks.map((week) => [week.credentialID, lineOf(week.resetAt, now) - week.used]))
  const roomOf = (credentialID: string) => Option.getOrElse(Option.fromUndefinedOr(room.get(credentialID)), () => 0)
  return { eligible: Arr.sort(paced.eligible, Order.flip(Order.mapInput(Order.Number, roomOf))), retryAt: paced.retryAt }
}
export const paceLayer = Layer.succeed(EvenPace, EvenPace.of({ pace: evenPace }))

/** The part of the gate's answer a start reads (the pool's `RpcGateAnswer`): whether the fleet takes one more, its words, and each login's width. */
export const GateWidths = Schema.Struct({
  gate: Schema.Struct({
    allowed: Schema.Boolean,
    text: Schema.String,
    logins: Schema.optionalKey(Schema.Array(Schema.Struct({ label: Schema.String, width: Schema.Finite, text: Schema.String, account: Schema.optionalKey(AccountStatus) }))),
    /** When a held fleet answer opens. */
    retryAt: Schema.optionalKey(Schema.Finite),
    /** The start's orchestrator forced it: the gate's words of what the force moved. */
    forced: Schema.optionalKey(Schema.String),
  }),
})
const decodeGate = Schema.decodeUnknownOption(GateWidths)

/** The pool's widths in its gate's answer: none when it names no login (Antigravity not tracked here, or off). */
export const widthsOf = ({ gate }: typeof GateWidths.Type): Option.Option<PoolWidth> =>
  Option.map(Option.filter(Option.fromUndefinedOr(gate.logins), (logins) => logins.length > 0), (logins) => ({
    allowed: gate.allowed, text: gate.text, logins,
    ...Option.match(Option.fromUndefinedOr(gate.retryAt), { onNone: () => ({}), onSome: (retryAt) => ({ retryAt }) }),
    ...Option.match(Option.fromUndefinedOr(gate.forced), { onNone: () => ({}), onSome: (forced) => ({ forced }) }),
  }))

export const layer = (ctx: Plugin.Context) => {
  // Bounded: a pool that is not loaded or not answering never holds a worker.
  const ask = (input: RpcRequest) => Effect.suspend(() => ctx.rpc(POOL_STATUS).antigravity(input)).pipe(Effect.timeoutOption("2 seconds"), Effect.ignoreCause)
  // The gate's widths (no slot taken); as a quote, a login read begun only when held on an old reading (the pool's `Source.quote`).
  const widths = (input: RpcRequest) =>
    Effect.suspend(() => ctx.rpc(POOL_STATUS).antigravity(input)).pipe(
      Effect.timeoutOption("2 seconds"),
      Effect.map((answer) => Option.flatMap(Option.flatMap(answer, decodeGate), widthsOf)),
      Effect.catchCause(() => Effect.succeed(Option.none<PoolWidth>())),
    )
  return Layer.succeed(
    PoolQuota,
    PoolQuota.of({
      // The start's session goes with the ask (no slot taken): the gate answers a start its orchestrator forced as one.
      widths: (sessionID: string) => widths({ action: "gate", agent: POOL_AGENT, paneId: sessionID }),
      quoted: widths({ action: "gate", agent: POOL_AGENT, quote: true }),
      record: (text: string) => ask({ action: "record", text }),
      started: (sessionID: string) => ask({ action: "gate", agent: POOL_AGENT, paneId: sessionID, recordStart: true }),
      ended: (sessionID: string) => ask({ action: "release", paneId: sessionID }),
    }),
  )
}