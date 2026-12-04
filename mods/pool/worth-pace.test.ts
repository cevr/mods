// The pace by where each window stands (the pool's Worth): an unread or stale window is held with its way
// out, never paced as empty and never let go unpaced; a fresh reading decides as it did (pace.test.ts).
import { describe, expect, test } from "bun:test"
import { Option, Schema } from "effect"
import { dispatchPace, NO_INFLIGHT, poolPace, type Standings } from "./pace.ts"
import type { AccountStatus, Standing } from "./status.ts"

const now = Date.parse("2026-11-04T15:00:00Z")
const minute = 60_000
const hour = 60 * minute
const day = 24 * hour
const MODEL = "claude-opus-5-5"
const reset = { "5h": now + hour, "7d": now + 3.5 * day }

/** A login never read. */
const unreadAccount = (credentialID: string): AccountStatus => ({ credentialID, live: 1, load: 0, noRoom: false })
/** A login read at `at`, its week at `week`, and a failed read since when `failed` says so. */
const account = (credentialID: string, at: number, week = 0.2, failed = Option.none<number>()): AccountStatus => ({
  ...unreadAccount(credentialID),
  reading: { at, usage: { at, samples: 1 }, windows: [{ name: "5h", utilization: 0.1, resetAt: reset["5h"], at }, { name: "7d", utilization: week, resetAt: reset["7d"], at }] },
  ...Option.match(failed, { onNone: () => ({}), onSome: (failedAt) => ({ usageReadFailure: { failedAt, nextTryAt: failedAt + 5 * minute } }) }),
})
/** Where a window stands, as the pool's Worth answers it (status.ts `Standing`; its schema is the provider's, out of a root file's reach). */
const Stands = Schema.TaggedUnion({
  Paced: { used: Schema.Finite, low: Schema.Finite, high: Schema.Finite, age: Schema.Finite, tokens: Schema.Finite, regime: Schema.Literals(["measured", "declared", "scale", "kinds"]) },
  Held: { why: Schema.Literals(["unread", "stale", "wide", "no-rate"]), way: Schema.String, low: Schema.optionalKey(Schema.Finite) },
})
const UNREAD_WAY = "its usage was never read: the pool reads it at its next usage read, and says so if the account must sign in first"
const STALE_WAY = "its last usage reading is 120 min old (more than 43 min): the pool reads it again at its next usage read"
const unread: Standing = Stands.cases.Held.make({ why: "unread", way: UNREAD_WAY })
const stale: Standing = Stands.cases.Held.make({ why: "stale", way: STALE_WAY, low: 10 })
const paced = (used: number, age: number): Standing => Stands.cases.Paced.make({ used, low: used, high: used, age, tokens: 0, regime: "measured" })
const both = (five: Standing, week: Standing) => [{ window: "5h", standing: five }, { window: "7d", standing: week }]

/** A quote of the pool, as its pace method gives one: of a model when one is named, here none. */
const quote = (accounts: ReadonlyArray<AccountStatus>, policy: { readonly standings?: Standings }, model?: string) => poolPace(accounts, now, NO_INFLIGHT, model, {}, policy)

/** The two ways a start is decided: a request of the model at its dispatch, and a quote with no model. */
const decide = (accounts: ReadonlyArray<AccountStatus>, standings = Option.none<Standings>()) => {
  const policy = Option.match(standings, { onNone: () => ({}), onSome: (each) => ({ standings: each }) })
  return [dispatchPace(accounts, now, {}, 0.005, MODEL, policy), quote(accounts, policy)]
}

describe("worth pace", () => {
  test("an unread login is held, and the hold names its way out, never 0% and never unpaced", () => {
    for (const answer of decide([unreadAccount("a")], Option.some({ a: both(unread, unread) })))
      expect(answer).toMatchObject({ ok: false, measured: false, admission: "held", reasonCode: "usage-unread", eligible: [], reason: `no account of the pool has usage it may be paced on: a 5h: ${UNREAD_WAY}; a 7d: ${UNREAD_WAY}`, retryAt: now + minute })
    // Without the pool's standings, the quote of the same pool is let go unpaced: the case this law ends.
    expect(decide([unreadAccount("a")])[1]).toEqual({ ok: true, measured: false, reason: "weekly pace unmeasured" })
  })

  test("a stale login is held with its way out when no read has failed since", () => {
    for (const answer of decide([account("a", now - 2 * hour)], Option.some({ a: both(stale, paced(20, 2 * hour)) })))
      expect(answer).toMatchObject({ ok: false, admission: "held", reasonCode: "usage-unread", reason: `no account of the pool has usage it may be paced on: a 5h: ${STALE_WAY}` })
  })

  test("a held login whose usage reads are failing says so, with how long ago the last one failed, beside its way out", () => {
    for (const answer of decide([account("a", now - 2 * hour, 0.2, Option.some(now - 3 * minute))], Option.some({ a: both(stale, paced(20, 2 * hour)) })))
      expect(answer).toMatchObject({ ok: false, admission: "held", reasonCode: "usage-unread", reason: `no account of the pool has usage it may be paced on: a 5h: ${STALE_WAY}; a's usage reads are failing: the last failed 3 min ago` })
    const never = { ...unreadAccount("a"), usageReadFailure: { failedAt: now - 7 * minute, nextTryAt: now + minute } }
    for (const answer of decide([never], Option.some({ a: both(unread, unread) })))
      expect(answer).toMatchObject({ ok: false, reason: `no account of the pool has usage it may be paced on: a 5h: ${UNREAD_WAY}; a 7d: ${UNREAD_WAY}; a's usage reads are failing: the last failed 7 min ago` })
    // A read that succeeded after the failure ends it: the login only waits for its next read.
    const mended = account("a", now - 2 * hour, 0.2, Option.some(now - 3 * hour))
    for (const answer of decide([mended], Option.some({ a: both(stale, paced(20, 2 * hour)) })))
      expect(answer).toMatchObject({ ok: false, reason: `no account of the pool has usage it may be paced on: a 5h: ${STALE_WAY}` })
  })

  test("a login read fresh decides as the reading does, whatever is said of another", () => {
    for (const week of [0.2, 0.75, 1]) {
      const fresh = [account("a", now - minute, week)]
      expect(decide(fresh, Option.some({ a: both(paced(10, minute), paced(100 * week, minute)) }))).toEqual(decide(fresh))
      const beside = [...fresh, unreadAccount("b")]
      expect(decide(beside, Option.some({ a: both(paced(10, minute), paced(100 * week, minute)), b: both(unread, unread) }))).toEqual(decide(beside))
    }
  })

  test("a login whose read failed while its estimate still stands sends on its last reported limits, as it did", () => {
    const failing = [account("a", now - 40 * minute, 0.2, Option.some(now - minute))]
    const answers = decide(failing, Option.some({ a: both(paced(10, 40 * minute), paced(20, 40 * minute)) }))
    expect(answers).toEqual(decide(failing))
    expect(answers[0]).toMatchObject({ ok: true, measured: false, eligible: ["a"] })
  })

  test("a login the standings do not answer for keeps the pace it had", () => {
    expect(decide([unreadAccount("a")], Option.some({}))).toEqual(decide([unreadAccount("a")]))
  })
})
