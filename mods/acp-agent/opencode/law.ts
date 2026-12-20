// The pool's one law over agy's logins, as the acp-agent asks it (service.ts
// `PoolLaw`): the shared pace and placement a pooled provider's request is
// admitted and placed by (Pool.place), the pool's one refusal class and how
// long a refusal holds, and the name a login is logged by. Pure: the server
// and the tests' doubles run this one.
import { Array as Arr, Layer, Option, Schema } from "effect"
import { scrub } from "@dotfiles/opencode-pool/available"
import { logAccount } from "@dotfiles/opencode-pool/log-account"
import { dispatchPace } from "@dotfiles/opencode-pool/pace"
import { rankPlacement } from "@dotfiles/opencode-pool/placement"
import { MODEL_REFUSAL_MS } from "@dotfiles/opencode-pool/quota"
import { refusesModel } from "@dotfiles/opencode-pool/provider/refusal"
import { AccountStatus } from "@dotfiles/opencode-pool/status"
import { type Law, type LawLogin, Placed } from "../admission.ts"
import { PoolLaw } from "../service.ts"

const isAccount = Schema.is(AccountStatus)

/**
 * The pool's one law for an agy start (admission.ts `Law`): each open login as the pool's shared pace reads an account
 * (`dispatchPace`, the pace a pooled provider's request is admitted by in Pool.place), with the conversations kept on
 * it and the models it refused held there alone; then the pool's shared placement order (`rankPlacement`) over them.
 */
export const agyLaw: Law = ({ now, model, logins, labels, forced }) => {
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
  // A start its orchestrator forced passes the week's even line as the pool's forced start does (model.ts `forcedPace`):
  // paced again with the line lifted when the even line alone (a soft hold) holds it; every other hold still holds.
  const paceOf = (some: ReadonlyArray<AccountStatus>) => {
    const asked = dispatchPace(some, now, {}, 0, Option.getOrUndefined(model), { forced })
    return Option.getOrElse(Option.map(Option.filter(Option.some(asked), (pace) => forced && !pace.ok && pace.soft === true), () => dispatchPace(some, now, {}, 0, Option.getOrUndefined(model), { forced, liftEvenLine: true })), () => asked)
  }
  const paced = Option.map(Arr.match(accounts, { onEmpty: () => Option.none<ReadonlyArray<AccountStatus>>(), onNonEmpty: Option.some }), paceOf)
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
