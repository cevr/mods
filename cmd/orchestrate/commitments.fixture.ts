// The setup commitments.sim.test.ts and commitments-callers.sim.test.ts share, split so each file keeps its CPU budget.
import { Effect } from "effect"
import { scratch } from "../../tests/scratch.ts"
import { boot, type Run } from "./orch-tools-world.ts"

export const COMMITMENTS = "commitments"

/** `body` on a world whose record is a fresh scratch file, removed after. */
export const onRecord = <A, E, R>(seed: number, body: (run: Run) => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => scratch("commitments-sim-")),
    (dir) => Effect.flatMap(boot(seed, true, { record: `${dir.path}/record.db` }), body),
    (dir) => Effect.sync(() => dir[Symbol.dispose]()),
  )

/** The record's section of a status or land answer: its lines from `Commitments:` on. */
export const sectionIn = (text: string): ReadonlyArray<string> => {
  const lines = text.split("\n")
  return lines.slice(Math.max(0, lines.findIndex((line) => line.startsWith("Commitments:"))))
}

export const three = { action: "add", source_kind: "owner-answer", source_ref: "ses_owner:q1", parts: ["p1", "p2", "p3"].map((id) => ({ id, title: `part ${id}` })) }
