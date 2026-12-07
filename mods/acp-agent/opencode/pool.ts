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
import { scrub } from "@dotfiles/opencode-pool/available"
import { logAccount } from "@dotfiles/opencode-pool/log-account"
import { dispatchPace } from "@dotfiles/opencode-pool/pace"
import { rankPlacement } from "@dotfiles/opencode-pool/placement"
import { MODEL_REFUSAL_MS, refusesModel } from "@dotfiles/opencode-pool/quota"
import { AccountStatus, POOL_STATUS } from "@dotfiles/opencode-pool/status"
import { lineOf, weeklyPace } from "@dotfiles/opencode-pool/weekly-pace"
import { type Law, type LawLogin, Placed, type PoolWidth } from "../admission.ts"
import type { Pace } from "../logins.ts"
import { EvenPace, PoolLaw, PoolQuota } from "../service.ts"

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

const isAccount = Schema.is(AccountStatus)

/**
 * The pool's one law for an agy start (admission.ts `Law`): each open login as the pool's shared pace reads an account
 * (`dispatchPace`, the pace a pooled provider's request is admitted by in Pool.place), with the conversations kept on
 * it and the models it refused held there alone; then the pool's shared placement order (`rankPlacement`) over them.
 */
export const agyLaw: Law = ({ now, model, logins, labels }) => {
  const refuses = (login: LawLogin) => login.refused.some(([refused]) => Option.contains(model, refused))
  const accounts = logins.flatMap((login) =>
    Option.toArray(Option.map(Option.filter(login.account, isAccount), (account): AccountStatus => ({
      ...account,
      live: login.live,
      ...Arr.match(login.refused, {
        onEmpty: () => ({}),
        onNonEmpty: (some) => ({ modelHolds: Object.fromEntries(some.map(([refused, until]) => [refused, { kind: "unauthorized" as const, at: now, until }])) }),
      }),
    }))))
  if (accounts.length > 0 && accounts.every((account) => Option.isNone(Option.fromUndefinedOr(account.reading)))) return Placed.cases.Unread.make({})
  const paced = Option.map(Arr.match(accounts, { onEmpty: () => Option.none<ReadonlyArray<AccountStatus>>(), onNonEmpty: Option.some }), (some) =>
    dispatchPace(some, now, {}, 0, Option.getOrUndefined(model)))
  if (Option.isSome(paced) && !paced.value.ok) return Placed.cases.Held.make({ reason: scrub(paced.value.reason, labels), retryAt: paced.value.retryAt })
  const admitted = Option.match(paced, {
    onNone: () => new Set(logins.map((login) => login.label)),
    onSome: (pace) => new Set(Option.getOrElse(Option.filter(Option.fromUndefinedOr(pace.eligible), () => pace.ok), () => accounts.map((account) => account.credentialID))),
  })
  const candidates = logins.filter((login) => admitted.has(login.label) && !refuses(login))
  const weekOf = (login: LawLogin) => Option.flatMap(Arr.findFirst(accounts, (account) => account.credentialID === login.label), (account) =>
    Option.flatMap(Option.fromUndefinedOr(account.reading), (reading) => Arr.findFirst(reading.windows, (window) => window.name === "7d")))
  const slots = logins.map((login) => ({
    slot: login.label,
    load: 0,
    live: login.live,
    held: false,
    noRoom: login.room <= 0,
    eligible: candidates.includes(login) && login.room > 0,
    ...Option.match(weekOf(login), {
      onNone: () => ({}),
      onSome: (week) => ({ weeklyUsed: week.utilization, ...Option.match(Option.fromUndefinedOr(week.resetAt), { onNone: () => ({}), onSome: (weeklyResetAt) => ({ weeklyResetAt }) }) }),
    }),
  }))
  const order = Arr.match(slots, { onEmpty: () => [], onNonEmpty: ([first, ...rest]) => rankPlacement({ slots: [first, ...rest], spent: 0, sessions: 0, now }) })
  const placeable = new Set(candidates.filter((login) => login.room > 0).map((login) => login.label))
  return Placed.cases.Ranked.make({ candidates: candidates.map((login) => login.label), order: order.filter((label) => placeable.has(label)) })
}

/** The pool's law as the acp-agent's `PoolLaw`: its placement, its one refusal class and how long one holds, its log name of a login. */
export const lawLayer = Layer.succeed(PoolLaw, PoolLaw.of({ place: agyLaw, refuses: refusesModel, refusalMs: MODEL_REFUSAL_MS, account: logAccount }))

/** The part of the gate's answer a start reads (the pool's `RpcGateAnswer`): whether the fleet takes one more, its words, and each login's width. */
export const GateWidths = Schema.Struct({
  gate: Schema.Struct({
    allowed: Schema.Boolean,
    text: Schema.String,
    logins: Schema.optionalKey(Schema.Array(Schema.Struct({ label: Schema.String, width: Schema.Finite, text: Schema.String, account: Schema.optionalKey(AccountStatus) }))),
    /** When a held fleet answer opens. */
    retryAt: Schema.optionalKey(Schema.Finite),
  }),
})
const decodeGate = Schema.decodeUnknownOption(GateWidths)

/** The pool's widths in its gate's answer: none when it names no login (Antigravity not tracked here, or off). */
export const widthsOf = ({ gate }: typeof GateWidths.Type): Option.Option<PoolWidth> =>
  Option.map(Option.filter(Option.fromUndefinedOr(gate.logins), (logins) => logins.length > 0), (logins) => ({
    allowed: gate.allowed, text: gate.text, logins,
    ...Option.match(Option.fromUndefinedOr(gate.retryAt), { onNone: () => ({}), onSome: (retryAt) => ({ retryAt }) }),
  }))

export const layer = (ctx: Plugin.Context) => {
  // Bounded: a pool that is not loaded or not answering never holds a worker.
  const ask = (input: RpcRequest) => Effect.suspend(() => ctx.rpc(POOL_STATUS).antigravity(input)).pipe(Effect.timeoutOption("2 seconds"), Effect.ignoreCause)
  // The gate's widths (no slot taken); as a quote, with no login read begun either (the pool's `Source.quote`).
  const widths = (input: RpcRequest) =>
    Effect.suspend(() => ctx.rpc(POOL_STATUS).antigravity(input)).pipe(
      Effect.timeoutOption("2 seconds"),
      Effect.map((answer) => Option.flatMap(Option.flatMap(answer, decodeGate), widthsOf)),
      Effect.catchCause(() => Effect.succeed(Option.none<PoolWidth>())),
    )
  return Layer.succeed(
    PoolQuota,
    PoolQuota.of({
      widths: widths({ action: "gate", agent: POOL_AGENT }),
      quoted: widths({ action: "gate", agent: POOL_AGENT, quote: true }),
      record: (text: string) => ask({ action: "record", text }),
      started: (sessionID: string) => ask({ action: "gate", agent: POOL_AGENT, paneId: sessionID, recordStart: true }),
      ended: (sessionID: string) => ask({ action: "release", paneId: sessionID }),
    }),
  )
}