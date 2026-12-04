import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { KNOWLTON } from "@dotfiles/decider/sabbath"
import { Admission, admit } from "./admission.ts"
import type { Login, Pace } from "./logins.ts"

/** Wednesday 2 December 2026, noon in Knowlton: no Sabbath holds. */
const WEDNESDAY_NOON = Date.parse("2026-12-02T17:00:00Z")

const open: Login = {
  label: "main",
  signedOut: false,
  unavailable: Option.none(),
  reading: Option.none(),
  notRead: Option.none(),
  exhaustedUntil: Option.none(),
  running: 0,
}
const unpaced: Pace = (weeks) => ({ eligible: weeks.map((each) => each.credentialID), retryAt: Option.none() })

const startWith = (running: number) => admit({ now: WEDNESDAY_NOON, running, logins: [open], place: KNOWLTON, pace: unpaced })

describe("agy admission", () => {
  test("sixteen agy workers run at once: with 15 running the 16th is admitted, with 16 running the 17th is held on the cap, never failed", () => {
    expect(startWith(15)._tag).toBe("Admitted")
    expect(startWith(16)).toEqual(Admission.cases.Held.make({ hold: "cap", reason: "16 agy workers already run; this one starts when one ends." }))
  })
})
