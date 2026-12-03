// The steps a session started, read from the call log the CallLog layer
// writes (call-line.ts): its `call` and `latched` lines whose description
// names a step (described.ts), by the unit each names; and its calls, each
// subagent with when it was started and last called (ledger.ts `callsIn`).
// The log is read whole on each ask; it grows by a line or two per
// subagent. No file is no steps; a line that does not read (a partial last
// line, another program's) is skipped.
import { readFile } from "node:fs/promises"
import { Array as Arr, Effect, Layer, Option, Schema } from "effect"
import { described } from "../described.ts"
import { unitOf } from "../idle.ts"
import { callsIn } from "../ledger.ts"
import { StepLog } from "../service.ts"

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null

/** The unit each line of `text` that `sessionID` started a step with names, once each, in order. */
export const unitsIn = (text: string, sessionID: string): ReadonlyArray<string> => {
  const units = new Set<string>()
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue
    let line: unknown
    try {
      line = JSON.parse(raw)
    } catch {
      continue
    }
    if (!isRecord(line) || line.sessionID !== sessionID || (line.kind !== "call" && line.kind !== "latched")) continue
    const step = described(typeof line.description === "string" ? line.description : undefined)
    const unit = step === undefined ? undefined : unitOf(step.rest)
    if (unit !== undefined) units.add(unit)
  }
  return [...units]
}

/** Every session that started a step of some unit in `text`, once each, in order. */
export const steppedIn = (text: string): ReadonlyArray<string> =>
  Arr.dedupe(
    text.split("\n").flatMap((raw) =>
      Option.toArray(Option.filter(Option.map(Schema.decodeUnknownOption(Said)(raw), (line) => line.sessionID), (sessionID) => unitsIn(raw, sessionID).length > 0)),
    ),
  )

/** A line's session, as JSON. */
const Said = Schema.fromJsonString(Schema.Struct({ sessionID: Schema.String }))

export const layer = (file: string) => {
  const text = Effect.tryPromise(() => readFile(file, "utf8")).pipe(Effect.orElseSucceed(() => ""))
  return Layer.succeed(StepLog, {
    units: Effect.fn("StepLog.units")(function* (sessionID: string) {
      return unitsIn(yield* text, sessionID)
    }),
    sessions: Effect.map(text, steppedIn),
    calls: Effect.fn("StepLog.calls")(function* (sessionID: string) {
      return callsIn(yield* text, sessionID)
    }),
  })
}
