// The status's ledger line: each cause once a session, and each clause of what being down costs the kept writes once
// a session too, whatever cause carries it.
import { describe, expect, test } from "bun:test"
import { Option } from "effect"
import { lostUnreadOf, noticeOf } from "./ledger-notice.ts"
import { LedgerUnavailable } from "./service.ts"

const down = (reason: string) => Option.some(new LedgerUnavailable({ reason }))
const CAP = "the oldest kept writes are dropped past the journal's cap of 10000"

describe("the status's ledger line", () => {
  test("a cost clause is told once a session, though the cause it comes with changes", () => {
    const told = new Set<string>()
    expect([
      noticeOf(told, "ses_a", down(`the ledger's process ended; ${CAP}`)),
      noticeOf(told, "ses_a", down(`the ledger failed session-report: StoreFailed; ${CAP}`)),
      noticeOf(told, "ses_a", down(`the ledger failed session-report: StoreFailed; ${CAP}`)),
      noticeOf(told, "ses_a", down(`the ledger failed session-report: StoreFailed; its journal /j cannot be written: EISDIR; ${CAP}`)),
      noticeOf(told, "ses_b", down(`the ledger's process ended; ${CAP}`)),
    ]).toEqual([
      [`ledger unavailable: the ledger's process ended; ${CAP}`],
      ["ledger unavailable: the ledger failed session-report: StoreFailed"],
      [],
      ["ledger unavailable: the ledger failed session-report: StoreFailed; its journal /j cannot be written: EISDIR"],
      [`ledger unavailable: the ledger's process ended; ${CAP}`],
    ])
  })

  test("that lost work could not be read is told once a session for each reason", () => {
    const told = new Set<string>()
    const said = (sessionID: string, reason: string) => lostUnreadOf(told, sessionID, reason).length
    expect([said("ses_a", "gone"), said("ses_a", "gone"), said("ses_a", "gone"), said("ses_b", "gone"), said("ses_a", "too old")]).toEqual([1, 0, 0, 1, 1])
  })
})
