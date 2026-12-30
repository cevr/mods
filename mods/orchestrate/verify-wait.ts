// Whether a session is an implementor handed back whose unit waits in verify for its batch's run: the ledger's session
// row names the implementor's unit and round, and the unit row is open in verify at that round (an accepted,
// landed, closed or dropped unit, or another phase or round, waits on nothing).
import { Option } from "effect"
import type { SessionRow, UnitRow } from "./ledger-store.ts"

/** The round of the hand-back whose unit waits for its batch's run; `verifying: false` with round 0 when it is not one. */
export interface VerifyWait {
  readonly verifying: boolean
  readonly round: number
}

export const NOT_VERIFYING: VerifyWait = { verifying: false, round: 0 }

/** The hand-back whose unit waits for its batch's run, or NOT_VERIFYING. */
export const verifyWaitOf = (session: Option.Option<SessionRow>, units: ReadonlyArray<UnitRow>): VerifyWait =>
  Option.match(session, {
    onNone: () => NOT_VERIFYING,
    onSome: (row) => {
      if (!Option.contains(row.role, "implementor") && !Option.contains(row.agent, "implementor")) return NOT_VERIFYING
      const unit = Option.flatMap(Option.all({ id: row.unit, run: row.run }), ({ id, run }) =>
        Option.fromUndefinedOr(units.find((each) => each.run === run && each.id === id)),
      )
      return Option.match(unit, {
        onNone: () => NOT_VERIFYING,
        onSome: (found) => {
          if (found.status !== "open" || found.phase !== "verify" || !Option.contains(row.round, found.round)) return NOT_VERIFYING
          return { verifying: true, round: found.round }
        },
      })
    },
  })
