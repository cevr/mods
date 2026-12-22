// The tools whose success a session does not need to act on (owner's context audit, 2026-12-21: 56% of the notices that
// started a turn reported one of these, a call nobody waited on). A call of one kept past its hold that succeeds
// starts no turn: its notice comes with the session's next request. Its failure wakes the session, and so does its end
// when a cell waited on its handle. Every other tool's end wakes. This is the one table: the registry is told at each
// open (mods/wake/handle.ts `Handle.routine`).
const ROUTINE: ReadonlySet<string> = new Set(["queue", "message", "commitments", "memory_save"])

/** The routine tools as a sentence names them (description.ts): "a, b or c". */
export const routineNames = [...ROUTINE].join(", ").replace(/, ([^,]*)$/, " or $1")

/** Whether a success of `tool` nobody waited on is told without a turn. */
export const isRoutine = (tool: string) => ROUTINE.has(tool)

/** The calls a line names apart: those whose any end wakes the session, and the routine ones. */
export const byRoutine = <Call extends { readonly name: string }>(calls: ReadonlyArray<Call>) => ({
  waking: calls.filter((call) => !isRoutine(call.name)),
  routine: calls.filter((call) => isRoutine(call.name)),
})
