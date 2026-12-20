// The pool's one law for an agy start its orchestrator forced (owner, Dec 20, q486: "Force those"): it passes the
// week's even line as the pool's forced start does (model.ts `forcedPace`, pace.ts `liftEvenLine`), and never the five
// hours' hold line.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import type { AccountStatus } from "@dotfiles/opencode-pool/status"
import { Placed } from "../admission.ts"
import { agyLaw } from "./law.ts"

const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")
const HOUR = 3_600_000
/** Two days into the week: its even line stands near 30%. */
const WEEK_RESET = WEDNESDAY_NOON + 5 * 24 * HOUR

/** A login as the pool's shared pace reads it (the pool's `accountOf`): its five hours and week, read now. */
const readAt = (used7: number, used5: number): AccountStatus => ({
  credentialID: "main", load: 0, live: 0, noRoom: false,
  reading: { at: WEDNESDAY_NOON, usage: { at: WEDNESDAY_NOON, samples: 1 }, windows: [
    { name: "5h", utilization: used5 / 100, resetAt: WEDNESDAY_NOON + 4 * HOUR },
    { name: "7d", utilization: used7 / 100, resetAt: WEEK_RESET },
  ] },
})
const lawOn = (account: AccountStatus, forced: boolean) =>
  agyLaw({ now: WEDNESDAY_NOON, model: Option.none(), labels: ["main"], forced, logins: [{ label: "main", live: 0, room: 1, refused: [], account: Option.some(account) }] })

describe("the law of an agy start its orchestrator forced", () => {
  test("it passes the week's even line for a forced start alone, and never the five hours' hold line", () => {
    expect(lawOn(readAt(60, 10), false)._tag).toBe("Held")
    expect(lawOn(readAt(60, 10), true)).toEqual(Placed.cases.Ranked.make({ candidates: ["main"], order: ["main"] }))
    expect(lawOn(readAt(60, 95), true)._tag).toBe("Held")
    expect(lawOn(readAt(99.5, 10), true)._tag).toBe("Held")
  })
})
